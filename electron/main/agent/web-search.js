// web_search 工具：由当前会话的供应商模型执行联网搜索。
// 仅 Responses 协议支持模型内置 web_search 工具；不再依赖 Tavily / DuckDuckGo。
const { classifyHttpStatus, joinUrl } = require('../gateway/client')

const DEFAULT_TIMEOUT_MS = 90000

class WebSearchError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'WebSearchError'
    Object.assign(this, details)
  }
}

function validateQuery(query) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new WebSearchError('搜索词 query 必须是非空字符串', {
      code: 'INVALID_QUERY',
      kind: 'validation'
    })
  }
  return query.trim()
}

// Responses 的正文在 output[].content[].output_text，来源在 annotations[].url_citation。
function collectOutput(json) {
  const texts = []
  const sources = []
  const seen = new Set()
  for (const item of Array.isArray(json && json.output) ? json.output : []) {
    if (!item || item.type !== 'message') continue
    for (const part of Array.isArray(item.content) ? item.content : []) {
      if (!part || part.type !== 'output_text' || typeof part.text !== 'string' || !part.text) {
        continue
      }
      texts.push(part.text)
      for (const a of Array.isArray(part.annotations) ? part.annotations : []) {
        if (!a || a.type !== 'url_citation' || !a.url || seen.has(a.url)) continue
        seen.add(a.url)
        sources.push({ title: String(a.title || ''), url: String(a.url) })
      }
    }
  }
  // 兼容部分中转：把正文直接放在 output_text 字段。
  if (!texts.length && json && typeof json.output_text === 'string' && json.output_text.trim()) {
    texts.push(json.output_text.trim())
  }
  const answer = texts.join('\n').trim()
  const sourceLines = sources.length
    ? `\n\n来源：\n${sources
        .map((s, i) => `${i + 1}. ${s.title || '(无标题)'} - ${s.url}`)
        .join('\n')}`
    : ''
  return { answer, sourceLines }
}

async function webSearch({
  baseUrl,
  apiKey,
  model,
  query,
  fetchImpl,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const q = validateQuery(query)
  if (!model) {
    throw new WebSearchError('当前运行没有可用模型，无法联网搜索', {
      code: 'NO_MODEL',
      kind: 'configuration'
    })
  }
  const impl = fetchImpl || globalThis.fetch
  let res
  try {
    res = await impl(joinUrl(baseUrl, '/responses'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        input: [
          {
            role: 'user',
            content: `请先调用联网搜索工具检索，再基于检索结果回答：${q}\n要求：关键结论标注来源；找不到可靠信息时明确说明。`
          }
        ],
        tools: [{ type: 'web_search' }],
        stream: false
      }),
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (e) {
    const timeout = !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError'))
    throw new WebSearchError(
      `联网搜索${timeout ? `超时（${timeoutMs}ms）` : '网络请求失败'}：${String(
        (e && e.message) || e
      ).slice(0, 300)}`,
      {
        code: timeout ? 'SEARCH_TIMEOUT' : 'SEARCH_NETWORK_ERROR',
        kind: timeout ? 'timeout' : 'network',
        timeoutMs
      }
    )
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new WebSearchError(
      `联网搜索失败（HTTP ${res.status}）：${String(detail || '').slice(0, 400)}`,
      { code: 'SEARCH_HTTP_ERROR', kind: classifyHttpStatus(res.status), status: res.status }
    )
  }
  let json
  try {
    json = await res.json()
  } catch {
    throw new WebSearchError('联网搜索返回了无法解析的响应', {
      code: 'SEARCH_BAD_JSON',
      kind: 'bad_response'
    })
  }
  if (json && json.status === 'failed' && json.error) {
    throw new WebSearchError(
      `联网搜索失败：${String(json.error.message || json.error.code || '模型服务返回失败').slice(0, 400)}`,
      { code: 'SEARCH_FAILED', kind: 'retryable' }
    )
  }
  const { answer, sourceLines } = collectOutput(json)
  if (!answer) {
    throw new WebSearchError(
      '模型未返回搜索正文（可能没有调用内置 web_search 工具），请重试或更换支持联网搜索的模型',
      { code: 'EMPTY_SEARCH_RESULT', kind: 'empty' }
    )
  }
  return answer + sourceLines
}

module.exports = { webSearch, WebSearchError }
