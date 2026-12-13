// Run 级上下文组装：预算计算、系统提示、检查点消息合并。
// 从 doAgentRun 拆出，保持纯函数，便于单测与审阅。

const { buildSystemMessage, systemBudgetFor } = require('./prompt')
const { messageChars } = require('./context')
const { CHARS_PER_TOKEN } = require('../gateway/model-info')

// contextChars 已由调用方按模型 contextWindow 与用户 maxChars 取较小值。
function computeContextBudgets(contextChars) {
  const budget = Math.max(2000, Number(contextChars) || 0)
  const softBudget = Math.max(2000, Math.floor(budget * 0.7))
  const hardBudget = Math.max(2000, Math.floor(budget * 0.9))
  // 单条工具结果最多占硬预算的 40%：一次大文件读取不能把整个上下文挤爆。
  const toolOutputChars = Math.min(20000, Math.max(2000, Math.floor(hardBudget * 0.4)))
  return { contextChars: budget, softBudget, hardBudget, toolOutputChars }
}

function buildRunSystemMessage({
  contextChars,
  workingDir,
  worktree = false,
  childAgent = false,
  systemPrompt = '',
  permission = 'confirm',
  cluster = false,
  knowledgeNote = '',
  projectInstructions = '',
  memoryText = ''
}) {
  return {
    role: 'system',
    content: buildSystemMessage({
      workingDir,
      worktree,
      childAgent,
      systemPrompt,
      permission,
      cluster,
      knowledgeNote,
      projectInstructions,
      memoryText,
      // 系统提示只占上下文预算的一半，AGENTS.md/记忆/知识库按剩余额度截断。
      maxChars: systemBudgetFor(contextChars)
    })
  }
}

// 有检查点时复用其中的消息（system 用本次重新渲染的版本），否则用会话上下文 + 目标。
function buildRunMessages({ systemMessage, context, goal, checkpoint }) {
  const baseMessages = [
    systemMessage,
    ...(Array.isArray(context) ? context : []),
    { role: 'user', content: goal }
  ]
  const messages =
    checkpoint && Array.isArray(checkpoint.messages) && checkpoint.messages.length
      ? [systemMessage, ...checkpoint.messages.slice(1)]
      : baseMessages
  return { baseMessages, messages }
}

// 用供应商返回的 usage 校准“字符 → token”比例：只做观测，不改变本 Run 的预算。
// 样本写入运行日志，供后续为具体模型配置 charsPerToken。
function createUsageCalibration() {
  let chars = 0
  let tokens = 0
  let samples = 0
  return {
    add(messages, usage) {
      const promptTokens = Number(usage && usage.prompt_tokens)
      if (!Number.isFinite(promptTokens) || promptTokens <= 0) return
      chars += (Array.isArray(messages) ? messages : []).reduce(
        (total, message) => total + messageChars(message),
        0
      )
      tokens += promptTokens
      samples += 1
    },
    summary() {
      if (!samples || !tokens) return null
      return {
        samples,
        chars,
        tokens,
        charsPerToken: Number((chars / tokens).toFixed(2))
      }
    }
  }
}

// 压缩事件的可观测指标：压缩前后字符/估算 token。只做统计，不参与裁剪决策。
function compactionMetrics({
  runId,
  conversationId,
  messages,
  plan,
  summary = '',
  charsPerToken = CHARS_PER_TOKEN,
  contextChars = 0,
  compactionCount = 0
} = {}) {
  const ratio = Number(charsPerToken) > 0 ? Number(charsPerToken) : CHARS_PER_TOKEN
  const messagesChars = (Array.isArray(messages) ? messages : []).reduce(
    (total, message) => total + messageChars(message),
    0
  )
  const summaryChars = String(summary || '').length
  const keptChars = (plan && plan.used) || 0
  return {
    runId,
    conversationId,
    droppedUnits: plan && Array.isArray(plan.droppedUnits) ? plan.droppedUnits.length : 0,
    droppedChars: (plan && plan.droppedChars) || 0,
    messagesChars,
    keptChars,
    budget: (plan && plan.budget) || 0,
    charsPerToken: ratio,
    estimatedTokensBefore: Math.ceil(messagesChars / ratio),
    estimatedTokensAfter: Math.ceil((keptChars + summaryChars) / ratio),
    summaryChars,
    contextChars,
    compactionCount
  }
}

module.exports = {
  computeContextBudgets,
  buildRunSystemMessage,
  buildRunMessages,
  createUsageCalibration,
  compactionMetrics
}
