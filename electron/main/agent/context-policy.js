// Agent 上下文预算策略：模型只提供能力（上下文窗口），Agent 决定策略，
// Context Manager（run-context.computeContextBudgets）负责执行。
//
// 优先级：Run 显式覆盖 > 项目策略 > Agent 全局策略。
// 返回 null 表示“未设策略”，由 contextCharsForModel 回退到模型窗口或默认值。

const CONTEXT_BUDGET_PRESETS = Object.freeze([
  { id: 'chat', label: '普通聊天', chars: 20000 },
  { id: 'code', label: '代码开发', chars: 120000 },
  { id: 'analysis', label: '大型项目分析', chars: 200000 }
])

function positiveChars(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

function resolveContextBudgetChars({ runChars, projectChars, agentChars } = {}) {
  for (const value of [runChars, projectChars, agentChars]) {
    const chars = positiveChars(value)
    if (chars) return chars
  }
  return null
}

module.exports = { CONTEXT_BUDGET_PRESETS, resolveContextBudgetChars }
