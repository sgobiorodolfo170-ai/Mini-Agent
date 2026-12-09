const { sseEvents, StreamTimeoutError } = require('./sse')

const DEFAULT_STREAM_TIMEOUTS = Object.freeze({
  connectTimeoutMs: 15000,
  firstByteTimeoutMs: 30000,
  idleTimeoutMs: 45000,
  totalTimeoutMs: 600000
})

const TIMEOUT_LABELS = {
  connect: '连接模型服务',
  first_byte: '等待首个响应字节',
  total: '模型流总时长'
}

class GatewayError extends Error {
  constructor(kind, status, detail, meta = {}) {
    super(detail || kind)
    this.name = 'GatewayError'
    this.kind = kind
    this.status = status || 0
    this.detail = detail || ''
    this.retryAfterMs =
      Number.isFinite(meta.retryAfterMs) && meta.retryAfterMs >= 0 ? meta.retryAfterMs : null
  }
}

// Retry-After 允许两种格式：秒数（RFC 9110 delay-seconds）或 HTTP-date。
function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null
  const text = String(value).trim()
  if (!text) return null
  if (/^\d+$/.test(text)) return Number(text) * 1000
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return null
  return Math.max(0, at - now)
}

function streamTimeout(phase, timeoutMs) {
  const error = new StreamTimeoutError(phase, timeoutMs)
  if (TIMEOUT_LABELS[phase]) error.message = `${TIMEOUT_LABELS[phase]}超时（${timeoutMs}ms）`
  return error
}

function abortError(signal) {
  if (signal && signal.reason && signal.reason.name === 'AbortError') return signal.reason
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function timeoutValue(value, fallback) {
  if (value == null) return fallback
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

function resolveTimeouts(timeouts) {
  const input = timeouts && typeof timeouts === 'object' ? timeouts : {}
  return Object.fromEntries(
    Object.entries(DEFAULT_STREAM_TIMEOUTS).map(([key, value]) => [
      key,
      timeoutValue(input[key], value)
    ])
  )
}

// Own the internal controller so timeout aborts can be distinguished from a
// user's AbortSignal even when fetch/body rejects with a generic AbortError.
function createStreamControl(externalSignal) {
  const controller = new AbortController()
  let failure = null
  let cancelled = false
  const onExternalAbort = () => {
    if (failure) return
    cancelled = true
    controller.abort(externalSignal.reason)
  }
  if (externalSignal?.aborted) onExternalAbort()
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

  return {
    signal: controller.signal,
    get error() {
      return failure || (cancelled ? abortError(externalSignal) : null)
    },
    timeout(error) {
      if (failure || cancelled) return
      failure = error
      controller.abort(error)
    },
    dispose() {
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

function waitForOperation(operation, control, timeoutMs, phase) {
  if (control.error) return Promise.reject(control.error)
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      control.signal.removeEventListener('abort', onAbort)
    }
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const onAbort = () => settle(reject, control.error || abortError(control.signal))
    const timer = timeoutMs
      ? setTimeout(() => {
          const error = streamTimeout(phase, timeoutMs)
          control.timeout(error)
          settle(reject, error)
        }, timeoutMs)
      : null
    control.signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(operation)
      .then(
        (value) => settle(resolve, value),
        (cause) => settle(reject, control.error || cause)
      )
  })
}

// Map an HTTP status to the key-scheduler semantic (mirrors apikey测试工具 conventions).
function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return 'invalid'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'retryable'
  if (status === 400 || status === 404 || status === 422) return 'bad_request'
  return 'retryable'
}

function joinUrl(base, p) {
  return `${String(base).replace(/\/+$/, '')}${p}`
}

// 供应商接口协议：默认 Chat Completions，可选 OpenAI Responses。
const PROTOCOLS = Object.freeze({
  CHAT_COMPLETIONS: 'chat_completions',
  RESPONSES: 'responses'
})

function normalizeProtocol(value) {
  return value === PROTOCOLS.RESPONSES ? PROTOCOLS.RESPONSES : PROTOCOLS.CHAT_COMPLETIONS
}

function textContent(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        return part && typeof part.text === 'string' ? part.text : ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return String(content)
}

// Chat Completions 的多模态分段 → Responses 的 input_* 分段。
function responsesContent(content) {
  if (!Array.isArray(content)) return textContent(content)
  return content.map((part) => {
    if (!part || typeof part !== 'object') return { type: 'input_text', text: String(part ?? '') }
    if (part.type === 'image_url') {
      const url =
        typeof part.image_url === 'string' ? part.image_url : part.image_url && part.image_url.url
      return { type: 'input_image', image_url: url || '' }
    }
    return { type: 'input_text', text: typeof part.text === 'string' ? part.text : '' }
  })
}

function responsesTool(tool) {
  if (!tool) return null
  if (!tool.function) return tool
  return {
    type: 'function',
    name: tool.function.name,
    description: tool.function.description || '',
    parameters: tool.function.parameters || { type: 'object', properties: {} }
  }
}

// Chat Completions 请求体 → Responses 请求体：system 提为 instructions，
// assistant.tool_calls 与 role=tool 转成 function_call / function_call_output 条目。
function toResponsesPayload(payload) {
  const body = { model: payload.model }
  const instructions = []
  const input = []
  for (const m of Array.isArray(payload.messages) ? payload.messages : []) {
    if (!m) continue
    if (m.role === 'system' || m.role === 'developer') {
      const text = textContent(m.content)
      if (text) instructions.push(text)
      continue
    }
    if (m.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id || '',
        output: textContent(m.content)
      })
      continue
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const text = textContent(m.content)
      if (text) input.push({ role: 'assistant', content: text })
      for (const tc of m.tool_calls) {
        const fn = (tc && tc.function) || {}
        if (!fn.name) continue
        input.push({
          type: 'function_call',
          call_id: (tc && tc.id) || '',
          name: fn.name,
          arguments: fn.arguments || '{}'
        })
      }
      continue
    }
    input.push({ role: m.role, content: responsesContent(m.content) })
  }
  if (instructions.length) body.instructions = instructions.join('\n\n')
  body.input = input
  if (payload.max_tokens != null) body.max_output_tokens = payload.max_tokens
  if (payload.temperature != null) body.temperature = payload.temperature
  if (payload.top_p != null) body.top_p = payload.top_p
  if (Array.isArray(payload.tools) && payload.tools.length) {
    body.tools = payload.tools.map(responsesTool).filter(Boolean)
  }
  body.stream = payload.stream !== false
  return body
}

function responsesUsage(usage) {
  if (!usage) return null
  return {
    prompt_tokens: Number(usage.input_tokens) || 0,
    completion_tokens: Number(usage.output_tokens) || 0,
    total_tokens: Number(usage.total_tokens) || 0
  }
}

// Responses 的截断原因落在 incomplete_details，而不是 finish_reason。
function responsesFinishReason(response) {
  if (!response) return null
  const reason = response.incomplete_details && response.incomplete_details.reason
  if (response.status === 'incomplete' || reason) {
    if (reason === 'max_output_tokens') return 'length'
    if (reason === 'content_filter') return 'content_filter'
    return 'length'
  }
  return 'stop'
}

function responsesToolCall(item, index) {
  return {
    id: item.call_id || item.id || `call_${index}`,
    type: 'function',
    function: { name: item.name || '', arguments: item.arguments || '{}' }
  }
}

// 非流式 Responses 响应（JSON）→ 与 chatStream 一致的返回结构。
function parseResponsesResult(json) {
  let content = ''
  const toolCalls = []
  for (const item of Array.isArray(json && json.output) ? json.output : []) {
    if (!item) continue
    if (item.type === 'function_call') {
      toolCalls.push(responsesToolCall(item, toolCalls.length))
      continue
    }
    if (item.type !== 'message') continue
    for (const part of item.content || []) {
      if (part && (part.type === 'output_text' || part.type === 'text') && part.text) {
        content += part.text
      }
    }
  }
  return {
    content,
    finishReason: responsesFinishReason(json),
    toolCalls,
    usage: responsesUsage(json && json.usage)
  }
}

// 流式 Responses 事件累加器：把 response.* 事件还原为正文、工具调用与用量。
function createResponsesState(onDelta) {
  let content = ''
  let finishReason = null
  let usage = null
  const calls = []
  const byItemId = new Map()
  const byIndex = new Map()

  const findCall = (ev) => {
    if (ev && ev.item_id && byItemId.has(ev.item_id)) return byItemId.get(ev.item_id)
    if (ev && Number.isInteger(ev.output_index) && byIndex.has(ev.output_index)) {
      return byIndex.get(ev.output_index)
    }
    return null
  }
  const ensureCall = (item, outputIndex) => {
    const existing =
      (item.id && byItemId.get(item.id)) ||
      (item.call_id && byItemId.get(item.call_id)) ||
      (Number.isInteger(outputIndex) && byIndex.get(outputIndex)) ||
      null
    const rec = existing || { id: '', name: '', arguments: '' }
    if (item.id) byItemId.set(item.id, rec)
    if (item.call_id) {
      rec.id = item.call_id
      byItemId.set(item.call_id, rec)
    }
    if (Number.isInteger(outputIndex)) byIndex.set(outputIndex, rec)
    if (item.name) rec.name = item.name
    if (!calls.includes(rec)) calls.push(rec)
    return rec
  }
  const absorbItem = (item, outputIndex) => {
    if (!item || item.type !== 'function_call') return
    const rec = ensureCall(item, outputIndex)
    if (typeof item.arguments === 'string' && item.arguments) rec.arguments = item.arguments
  }
  // 部分兼容实现只给 response.completed 的完整 output，不逐个发 delta。
  const absorbOutput = (response) => {
    if (!response || !Array.isArray(response.output)) return
    response.output.forEach((item, i) => {
      if (!item) return
      if (item.type === 'function_call') {
        absorbItem(item, i)
        return
      }
      if (item.type !== 'message' || content) return
      const text = (item.content || [])
        .filter((p) => p && (p.type === 'output_text' || p.type === 'text') && p.text)
        .map((p) => p.text)
        .join('')
      if (!text) return
      content += text
      if (onDelta) onDelta(text)
    })
  }

  return {
    handle(ev) {
      if (!ev) return
      const type = ev.type
      if (type === 'response.output_text.delta') {
        if (typeof ev.delta === 'string' && ev.delta) {
          content += ev.delta
          if (onDelta) onDelta(ev.delta)
        }
        return
      }
      if (type === 'response.output_item.added' || type === 'response.output_item.done') {
        absorbItem(ev.item, ev.output_index)
        return
      }
      if (type === 'response.function_call_arguments.delta') {
        const rec = findCall(ev)
        if (rec && typeof ev.delta === 'string') rec.arguments += ev.delta
        return
      }
      if (type === 'response.function_call_arguments.done') {
        const rec = findCall(ev)
        if (rec && typeof ev.arguments === 'string') rec.arguments = ev.arguments
        return
      }
      if (type === 'response.completed' || type === 'response.incomplete') {
        const response = ev.response || {}
        usage = responsesUsage(response.usage) || usage
        finishReason = responsesFinishReason(response)
        absorbOutput(response)
        return
      }
      if (type === 'response.failed') {
        const error = (ev.response && ev.response.error) || {}
        throw new GatewayError(
          'retryable',
          0,
          String(error.message || '模型服务返回失败').slice(0, 800)
        )
      }
      if (type === 'error') {
        const status = Number(ev.status) || 0
        throw new GatewayError(
          classifyHttpStatus(status || 500),
          status,
          String(ev.message || ev.code || '模型服务返回错误').slice(0, 800)
        )
      }
    },
    result() {
      return {
        content,
        finishReason,
        toolCalls: calls
          .filter((c) => c.name)
          .map((c) => ({
            id: c.id || c.name,
            type: 'function',
            function: { name: c.name, arguments: c.arguments || '{}' }
          })),
        usage
      }
    }
  }
}

function mergeToolCall(acc, tc) {
  const idx = typeof tc.index === 'number' ? tc.index : acc.length
  while (acc.length <= idx)
    acc.push({ id: '', type: 'function', function: { name: '', arguments: '' } })
  const t = acc[idx]
  if (tc.id) t.id = tc.id
  if (tc.function) {
    if (tc.function.name) t.function.name += tc.function.name
    if (tc.function.arguments) t.function.arguments += tc.function.arguments
  }
  return t
}

// Stream a chat completion. Returns the full assembled result. Timeouts are
// configurable per call; zero disables an individual deadline.
// protocol 决定请求路径与报文格式：chat_completions（默认）或 responses。
async function chatStream(
  { baseUrl, apiKey, payload, protocol },
  { fetchImpl = globalThis.fetch, signal, onDelta, timeouts: configuredTimeouts } = {}
) {
  const kind = normalizeProtocol(protocol)
  const responses = kind === PROTOCOLS.RESPONSES
  const timeouts = resolveTimeouts(configuredTimeouts)
  const control = createStreamControl(signal)
  let totalTimer = null
  let firstByteTimer = null
  const clearFirstByteTimer = () => {
    if (firstByteTimer) clearTimeout(firstByteTimer)
    firstByteTimer = null
  }

  try {
    if (control.error) throw control.error
    if (timeouts.totalTimeoutMs) {
      totalTimer = setTimeout(
        () => control.timeout(streamTimeout('total', timeouts.totalTimeoutMs)),
        timeouts.totalTimeoutMs
      )
    }

    let res
    try {
      res = await waitForOperation(
        () =>
          fetchImpl(joinUrl(baseUrl, responses ? '/responses' : '/chat/completions'), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify(responses ? toResponsesPayload(payload) : payload),
            signal: control.signal
          }),
        control,
        timeouts.connectTimeoutMs,
        'connect'
      )
    } catch (e) {
      if (control.error) throw control.error
      if (e && e.name === 'AbortError') throw e
      const cause = e && e.cause ? String(e.cause.message || e.cause) : ''
      throw new GatewayError(
        'network_error',
        0,
        [String((e && e.message) || e), cause].filter(Boolean).join(' | ')
      )
    }

    if (timeouts.firstByteTimeoutMs) {
      firstByteTimer = setTimeout(
        () => control.timeout(streamTimeout('first_byte', timeouts.firstByteTimeoutMs)),
        timeouts.firstByteTimeoutMs
      )
    }
    if (!res.ok) {
      const detail = await waitForOperation(() => res.text().catch(() => ''), control, 0)
      const retryAfter = parseRetryAfter(res.headers && res.headers.get?.('retry-after'))
      throw new GatewayError(classifyHttpStatus(res.status), res.status, detail.slice(0, 800), {
        retryAfterMs: retryAfter
      })
    }
    // Responses 的非流式调用直接返回 JSON，不依赖 SSE 事件流。
    if (responses && payload && payload.stream === false) {
      const json = await waitForOperation(() => res.json(), control, 0)
      if (control.error) throw control.error
      return parseResponsesResult(json)
    }
    if (!res.body) throw new GatewayError('retryable', res.status, 'empty response body')

    if (responses) {
      // 流式 Responses：逐条消费 response.* 事件。
      const state = createResponsesState(onDelta)
      for await (const ev of sseEvents(res.body, {
        signal: control.signal,
        firstEventTimeoutMs: timeouts.firstByteTimeoutMs,
        idleTimeoutMs: timeouts.idleTimeoutMs,
        onChunk: clearFirstByteTimer,
        onTimeout: control.timeout
      })) {
        if (control.error) throw control.error
        state.handle(ev)
      }
      if (control.error) throw control.error
      return state.result()
    }

    let content = ''
    let finishReason = null
    let usage = null
    const toolCalls = []
    for await (const ev of sseEvents(res.body, {
      signal: control.signal,
      firstEventTimeoutMs: timeouts.firstByteTimeoutMs,
      idleTimeoutMs: timeouts.idleTimeoutMs,
      onChunk: clearFirstByteTimer,
      onTimeout: control.timeout
    })) {
      if (control.error) throw control.error
      if (ev.usage) usage = ev.usage
      const choice = ev.choices && ev.choices[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason
      const d = choice.delta || {}
      if (typeof d.content === 'string' && d.content.length > 0) {
        content += d.content
        if (onDelta) onDelta(d.content)
      }
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) mergeToolCall(toolCalls, tc)
      }
    }
    if (control.error) throw control.error
    return { content, finishReason, toolCalls, usage }
  } finally {
    if (totalTimer) clearTimeout(totalTimer)
    clearFirstByteTimer()
    control.dispose()
  }
}

// Non-streaming completion (used for small utility calls).
async function chatOnce(opts, extras = {}) {
  return chatStream({ ...opts, payload: { ...opts.payload, stream: false } }, extras)
}

module.exports = {
  GatewayError,
  StreamTimeoutError,
  DEFAULT_STREAM_TIMEOUTS,
  PROTOCOLS,
  normalizeProtocol,
  toResponsesPayload,
  parseResponsesResult,
  classifyHttpStatus,
  parseRetryAfter,
  joinUrl,
  chatStream,
  chatOnce,
  mergeToolCall
}
