// 智能任务的消息预算：只裁剪发给模型的那一份，循环自身的完整消息仍用于检查点与审计。
//
// 约束：
// - system（身份/权限/记忆/知识库）永远保留；
// - 最早的用户消息是任务目标，必须保留，否则长任务会把目标裁掉；
// - assistant.tool_calls 与其后的 tool 结果必须成组保留，不能产生孤立的 tool 消息；
// - 预算按字符近似（与 gateway/context.js 的普通对话口径一致），不是 token 精确计数。

const DEFAULT_MAX_CHARS = 12000
const MIN_BUDGET_CHARS = 2000

function contentChars(content) {
  if (typeof content === 'string') return content.length
  if (Array.isArray(content)) {
    return content.reduce((total, part) => {
      if (!part || typeof part !== 'object') return total
      if (part.type === 'text') return total + String(part.text || '').length
      // 图片按固定成本计，避免 base64 把预算瞬间吃光；真正的 token 成本由模型侧决定。
      if (part.type === 'image_url') return total + 256
      return total
    }, 0)
  }
  return 0
}

function messageChars(message) {
  if (!message) return 0
  let total = contentChars(message.content)
  if (Array.isArray(message.tool_calls)) total += JSON.stringify(message.tool_calls).length
  return total
}

function unitChars(unit) {
  return unit.reduce((total, message) => total + messageChars(message), 0)
}

// 把消息序列切成不可拆的组：assistant(tool_calls) + 紧随其后的 tool 结果。
// 没有对应 assistant 的 tool 消息无法单独发给模型，直接丢弃。
function groupUnits(messages) {
  const units = []
  let index = 0
  while (index < messages.length) {
    const message = messages[index]
    if (message && message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      const unit = [message]
      index += 1
      while (index < messages.length && messages[index] && messages[index].role === 'tool') {
        unit.push(messages[index])
        index += 1
      }
      units.push(unit)
      continue
    }
    if (message && message.role === 'tool') {
      // 孤立 tool 消息：跳过（正常路径不会出现，恢复的旧检查点可能留下）。
      index += 1
      continue
    }
    units.push([message])
    index += 1
  }
  return units
}

function trimAgentMessages(messages, maxChars = DEFAULT_MAX_CHARS) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length <= 2) return list

  const parsed = Number(maxChars)
  const budget = Math.max(
    MIN_BUDGET_CHARS,
    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CHARS
  )
  const system = list[0] && list[0].role === 'system' ? list[0] : null
  const body = system ? list.slice(1) : list.slice()
  if (!body.length) return list

  const units = groupUnits(body)
  if (!units.length) return system ? [system] : []

  const goalIndex = units.findIndex((unit) =>
    unit.some((message) => message.role === 'user' && contentChars(message.content) > 0)
  )
  const lastIndex = units.length - 1
  const selected = new Set()
  let used = system ? messageChars(system) : 0

  // 先保住最后一段（模型即将响应的上下文）与任务目标；两者可能重合。
  for (const index of [lastIndex, goalIndex]) {
    if (index < 0 || selected.has(index)) continue
    selected.add(index)
    used += unitChars(units[index])
  }

  for (let index = units.length - 1; index >= 0; index -= 1) {
    if (selected.has(index)) continue
    const size = unitChars(units[index])
    if (used + size > budget) break
    selected.add(index)
    used += size
  }

  const out = []
  if (system) out.push(system)
  for (let index = 0; index < units.length; index += 1) {
    if (selected.has(index)) out.push(...units[index])
  }

  const dropped = units.length - selected.size
  if (dropped > 0) {
    out.splice(system ? 1 : 0, 0, {
      role: 'system',
      content: `（上下文已裁剪：省略了 ${dropped} 段较早消息；需要时请重新读取文件或重新检索。）`
    })
  }
  return out
}

module.exports = {
  DEFAULT_MAX_CHARS,
  MIN_BUDGET_CHARS,
  contentChars,
  messageChars,
  groupUnits,
  trimAgentMessages
}
