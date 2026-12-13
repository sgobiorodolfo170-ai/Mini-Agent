// Pure agent loop: model-call driven tool execution with risk gates.
// Dependencies are injected so this stays unit-testable.
const { truncateText } = require('./truncate')

// 只读且无共享状态的工具：同一批调用可以并发执行，缩短长任务延迟。
// 浏览器/电脑/会话类只读工具依赖共享运行时，不在此列。
const PARALLEL_SAFE_TOOLS = new Set(['list_dir', 'read_file', 'search_files', 'grep_files'])

function safeParseJson(s) {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

function isParallelSafe(tool) {
  return !!tool && tool.risk === 'readonly' && PARALLEL_SAFE_TOOLS.has(tool.name)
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

  const pushToolMessage = ({ tc, name, ok, resultText }) => {
    if (typeof resultText !== 'string') resultText = String(resultText == null ? '' : resultText)
    resultText = truncateText(resultText, { maxChars: maxToolOutputChars })
    if (onEvent) onEvent('tool-done', { name, ok, result: resultText })
    heartbeat('tool_done', { tool: name, ok })
    msgs.push({ role: 'tool', tool_call_id: tc.id || name, content: resultText })
  }
  const checkpoint = (pendingToolCalls) => {
    if (!onCheckpoint) return undefined
    return onCheckpoint({
      phase: 'tool_done',
      step: steps,
      messages: [...msgs],
      pendingToolCalls,
      stepsUsed: steps
    })
  }
  const readResult = (value) => {
    if (isMultimodalResult(value)) {
      const textParts = value.content
        .filter((part) => part && part.type === 'text' && part.text)
        .map((part) => String(part.text))
      const imageParts = value.content.filter(isImagePart)
      return { text: textParts.join('\n') || '(工具返回了图片)', images: imageParts }
    }
    return { text: typeof value === 'string' ? value : JSON.stringify(value), images: [] }
  }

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
      if (isStopped?.()) {
        status = 'stopped'
        break loop
      }
      const tc = toolCalls[i]
      const name = tc.function && tc.function.name
      const args = safeParseJson((tc.function && tc.function.arguments) || '{}') || {}
      const tool = toolMap[name]

      // 成批只读安全工具：判定仍逐个进行（不会弹确认），执行并发，结果按原顺序落消息。
      let runEnd = i
      if (isParallelSafe(tool)) {
        while (runEnd < toolCalls.length) {
          const next = toolCalls[runEnd]
          const nextTool = toolMap[next.function && next.function.name]
          if (!isParallelSafe(nextTool)) break
          runEnd++
        }
      }
      if (runEnd - i > 1) {
        const prepared = []
        for (let k = i; k < runEnd; k++) {
          const item = toolCalls[k]
          const itemName = item.function && item.function.name
          const itemArgs = safeParseJson((item.function && item.function.arguments) || '{}') || {}
          const itemTool = toolMap[itemName]
          const riskLevel = itemTool ? itemTool.risk : 'readonly'
          heartbeat('tool_decide', { tool: itemName })
          const decision = decide
            ? await decide({ name: itemName, args: itemArgs, riskLevel, exists: !!itemTool })
            : null
          const allowed = decide ? !!decision.allowed : true
          if (onEvent)
            onEvent('tool-start', {
              name: itemName,
              args: redactArgs(itemName, itemArgs),
              riskLevel,
              allowed
            })
          prepared.push({ item, itemName, itemArgs, tool: itemTool, allowed, decision })
        }
        const outputs = await Promise.all(
          prepared.map(async ({ item, itemName, itemArgs, tool: itemTool, allowed, decision }) => {
            if (!allowed) {
              return {
                ok: false,
                text: (decision && decision.denyMessage) || '用户拒绝执行该操作',
                images: []
              }
            }
            heartbeat('tool_execute', { tool: itemName })
            try {
              const result = readResult(await execute(itemTool, itemArgs, item.id))
              return { ok: true, ...result }
            } catch (e) {
              return {
                ok: false,
                text: `工具执行失败: ${String((e && e.message) || e)}`,
                images: []
              }
            }
          })
        )
        for (let k = 0; k < prepared.length; k++) {
          const { item, itemName } = prepared[k]
          const output = outputs[k]
          let text = output.text
          if (output.images.length) {
            if (supportsVision) pendingImages.push(...output.images)
            else text += '\n（当前模型未启用视觉，图片已省略）'
          }
          pushToolMessage({ tc: item, name: itemName, ok: output.ok, resultText: text })
        }
        await checkpoint(toolCalls.slice(runEnd))
        i = runEnd - 1
        if (isTransferred?.()) {
          status = 'transferred'
          break loop
        }
        if (isStopped?.()) {
          status = 'stopped'
          break loop
        }
        continue
      }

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
      let images = []
      if (!tool) {
        ok = false
        resultText = `未知工具: ${name}`
      } else if (!allowed) {
        ok = false
        resultText = (decision && decision.denyMessage) || '用户拒绝执行该操作'
      } else {
        heartbeat('tool_execute', { tool: name })
        try {
          const result = readResult(await execute(tool, args, tc.id))
          resultText = result.text
          images = result.images
        } catch (e) {
          ok = false
          resultText = `工具执行失败: ${String((e && e.message) || e)}`
        }
      }
      if (images.length) {
        if (supportsVision) pendingImages.push(...images)
        else resultText += '\n（当前模型未启用视觉，图片已省略）'
      }
      pushToolMessage({ tc, name, ok, resultText })
      await checkpoint(toolCalls.slice(i + 1))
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

module.exports = { runAgentLoop, safeParseJson, PARALLEL_SAFE_TOOLS }
