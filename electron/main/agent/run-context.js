// Run 级上下文组装：预算计算、系统提示、检查点消息合并。
// 从 doAgentRun 拆出，保持纯函数，便于单测与审阅。

const { buildSystemMessage, systemBudgetFor } = require('./prompt')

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

module.exports = {
  computeContextBudgets,
  buildRunSystemMessage,
  buildRunMessages
}
