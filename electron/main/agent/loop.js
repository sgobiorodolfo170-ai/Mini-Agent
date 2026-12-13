// Pure agent loop: model-call driven tool execution with risk gates.
// Dependencies are injected so this stays unit-testable.
const { truncateText } = require('./truncate')

function safeParseJson(s) {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

async function runAgentLoop({
  messages,
  modelCall,
  toolMap,
  maxSteps = 15,
  initialSteps = 0,
  decide,
  execute,
  redactArgs = (_name, args) => args,
  onEvent,
  onCheckpoint,
  onHeartbeat,
  isStopped,
  isTransferred,
  supportsVision = false,
  maxToolOutputChars = 20000
}) {
  const msgs = [...messages]
  let steps = initialSteps
  let status = 'done'
  let endedWithToolCalls = false
  let terminalReason = null
  const heartbeat = (phase, extra = {}) => {
    if (onHeartbeat) onHeartbeat({ phase, step: steps, stepsUsed: steps, ...extra })
  }

  const isImagePart = (part) => !!(part && part.type === 'image_url' && part.image_url)
  const isMultimodalResult = (value) =>
    !!(
      value &&
      typeof value === 'object' &&
      Array.isArray(value.content) &&
      value.content.some(isImagePart)
    )

  loop: while (steps < maxSteps) {
    if (isStopped && isStopped()) {
      status = 'stopped'
      break
    }
    steps++
    heartbeat('before_model')
    if (onCheckpoint) {
      await onCheckpoint({
        phase: 'before_model',
        step: steps,
        messages: [...msgs],
        pendingToolCalls: [],
        stepsUsed: steps
      })
    }
    heartbeat('model_call')
    const resp = await modelCall(msgs, { phase: 'model_call', step: steps, stepsUsed: steps })
    if (resp?.stopped || isStopped?.()) {
      status = 'stopped'
      break
    }
    heartbeat('model_done')
    const toolCalls = (resp && resp.toolCalls) || []
    if (resp && resp.content) {
      msgs.push({
        role: 'assistant',
        content: resp.content,
        tool_calls: toolCalls.length ? toolCalls : undefined
      })
    } else if (toolCalls.length) {
      msgs.push({ role: 'assistant', content: '', tool_calls: toolCalls })
    }
    if (onEvent) onEvent('assistant', { content: resp && resp.content, toolCalls })
    if (onCheckpoint) {
      await onCheckpoint({
        phase: 'model_done',
        step: steps,
        messages: [...msgs],
        pendingToolCalls: toolCalls,
        stepsUsed: steps
      })
    }

    if (!toolCalls.length) {
      const finishReason = resp && resp.finishReason
      if (finishReason === 'length' || finishReason === 'content_filter') {
        terminalReason = finishReason === 'length' ? 'output_truncated' : 'content_filtered'
        status = finishReason === 'length' ? 'truncated' : 'error'
        break
      }
      endedWithToolCalls = false
      break
    }

    // 输出被截断/拦截时，工具参数可能不完整，绝不能继续执行；为每个调用补一条
    // tool 消息保持消息序列完整，便于恢复与审计。
    const finishReason = resp && resp.finishReason
    if (finishReason === 'length' || finishReason === 'content_filter') {
      const why =
        finishReason === 'length'
          ? '模型输出达到长度上限被截断，未执行该工具调用'
          : '模型输出被内容策略拦截，未执行该工具调用'
      for (const tc of toolCalls) {
        msgs.push({
          role: 'tool',
          tool_call_id: tc.id || (tc.function && tc.function.name) || 'unknown',
          content: `未执行：${why}`
        })
      }
      terminalReason = finishReason === 'length' ? 'output_truncated' : 'content_filtered'
      status = finishReason === 'length' ? 'truncated' : 'error'
      if (onCheckpoint) {
        await onCheckpoint({
          phase: 'tool_done',
          step: steps,
          messages: [...msgs],
          pendingToolCalls: [],
          stepsUsed: steps
        })
      }
      break
    }
    endedWithToolCalls = true

    const pendingImages = []
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i]
      if (isStopped?.()) {
        status = 'stopped'
        break loop
      }
      const name = tc.function && tc.function.name
      const args = safeParseJson((tc.function && tc.function.arguments) || '{}') || {}
      const tool = toolMap[name]
      const riskLevel = tool ? tool.risk : 'readonly'
      heartbeat('tool_decide', { tool: name })
      let allowed = true
      let decision = null
      if (decide) {
        decision = await decide({ name, args, riskLevel, exists: !!tool })
        allowed = !!decision.allowed
      }
      if (onEvent) onEvent('tool-start', { name, args: redactArgs(name, args), riskLevel, allowed })

      let resultText
      let ok = true
      if (!tool) {
        ok = false
        resultText = `未知工具: ${name}`
      } else if (!allowed) {
        ok = false
        resultText = (decision && decision.denyMessage) || '用户拒绝执行该操作'
      } else {
        heartbeat('tool_execute', { tool: name })
        try {
          const r = await execute(tool, args, tc.id)
          if (isMultimodalResult(r)) {
            const textParts = r.content
              .filter((part) => part && part.type === 'text' && part.text)
              .map((part) => String(part.text))
            const imageParts = r.content.filter(isImagePart)
            resultText = textParts.join('\n') || '(工具返回了图片)'
            if (supportsVision) pendingImages.push(...imageParts)
            else resultText += '\n（当前模型未启用视觉，图片已省略）'
          } else {
            resultText = typeof r === 'string' ? r : JSON.stringify(r)
          }
        } catch (e) {
          ok = false
          resultText = `工具执行失败: ${String((e && e.message) || e)}`
        }
      }
      if (typeof resultText !== 'string') resultText = String(resultText == null ? '' : resultText)
      resultText = truncateText(resultText, { maxChars: maxToolOutputChars })
      if (onEvent) onEvent('tool-done', { name, ok, result: resultText })
      heartbeat('tool_done', { tool: name, ok })
      msgs.push({ role: 'tool', tool_call_id: tc.id || name, content: resultText })
      if (onCheckpoint) {
        await onCheckpoint({
          phase: 'tool_done',
          step: steps,
          messages: [...msgs],
          pendingToolCalls: toolCalls.slice(i + 1),
          stepsUsed: steps
        })
      }
      if (isTransferred?.()) {
        status = 'transferred'
        break loop
      }
      if (isStopped?.()) {
        status = 'stopped'
        break loop
      }
    }
    // 图片放在所有 tool 消息之后，避免打断 assistant.tool_calls → tool 的配对；
    // tool 消息本身只保留文本，base64 不进入日志/审计。
    if (pendingImages.length) {
      msgs.push({
        role: 'user',
        content: [
          { type: 'text', text: '以下是工具返回的图片，请结合图片继续完成任务。' },
          ...pendingImages
        ]
      })
      if (onCheckpoint) {
        await onCheckpoint({
          phase: 'tool_done',
          step: steps,
          messages: [...msgs],
          pendingToolCalls: [],
          stepsUsed: steps
        })
      }
    }
  }
  if (status === 'done' && endedWithToolCalls) status = 'max_steps'
  return { status, messages: msgs, steps, reason: terminalReason }
}

module.exports = { runAgentLoop, safeParseJson }
