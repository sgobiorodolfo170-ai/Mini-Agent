// 一次模型请求的上下文明细：与真正发出去的消息同源统计，不做估算。
// 分类口径与裁剪逻辑一致（content 字符数、tool_calls 的 JSON 长度、工具 schema 的 JSON 长度）。

const { contentChars } = require('./agent/context')

// 展示顺序固定，避免不同请求因消息顺序不同而让分类跳动。
const ROW_ORDER = [
  'system',
  'project',
  'memory',
  'knowledge',
  'tools',
  'user',
  'assistant',
  'toolCalls',
  'toolResults',
  'summary'
]

const ROW_LABELS = {
  system: '系统提示',
  project: '项目指令',
  memory: '长期记忆',
  knowledge: '知识库',
  tools: '工具定义',
  user: '用户消息',
  assistant: '助手回复',
  toolCalls: '工具调用',
  toolResults: '工具结果',
  summary: '上下文摘要'
}

function positive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function jsonChars(value) {
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

// messages 是本次请求真正发送的消息；tools 是随请求发送的工具 schema。
// parts 用于把 system 消息里的可选分片单独归类（按拼接顺序 knowledge → project → memory），
// 各分片都会被夹到 system 长度以内，保证分类之和等于真实 system 长度。
// extraSystemCategory 是除首条 system 外其余 system 消息的归类：
// Agent 路径里是压缩摘要（summary），普通对话路径里第二条 system 是知识库（knowledge）。
function requestUsage({
  messages,
  tools = null,
  limitChars = 0,
  parts = null,
  extraSystemCategory = 'summary'
} = {}) {
  const counts = new Map()
  const add = (id, chars) => {
    const n = Math.max(0, Math.round(Number(chars) || 0))
    if (!n) return
    counts.set(id, (counts.get(id) || 0) + n)
  }
  const split = parts && typeof parts === 'object' ? parts : {}
  let firstSystem = true

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message) continue
    const content = contentChars(message.content)
    if (message.role === 'system') {
      if (!firstSystem) {
        add(extraSystemCategory, content)
        continue
      }
      firstSystem = false
      let left = content
      for (const id of ['knowledge', 'project', 'memory']) {
        const take = Math.min(positive(split[id]), left)
        add(id, take)
        left -= take
      }
      add('system', left)
      continue
    }
    if (message.role === 'tool') {
      add('toolResults', content)
      continue
    }
    if (message.role === 'assistant') {
      add('assistant', content)
      if (Array.isArray(message.tool_calls)) add('toolCalls', jsonChars(message.tool_calls))
      continue
    }
    add(message.role === 'user' ? 'user' : 'assistant', content)
  }

  if (tools) add('tools', jsonChars(tools))

  const rows = ROW_ORDER.filter((id) => counts.get(id)).map((id) => ({
    id,
    label: ROW_LABELS[id],
    chars: counts.get(id)
  }))
  return {
    limitChars: positive(limitChars),
    usedChars: rows.reduce((sum, row) => sum + row.chars, 0),
    rows
  }
}

module.exports = { ROW_ORDER, ROW_LABELS, requestUsage }
