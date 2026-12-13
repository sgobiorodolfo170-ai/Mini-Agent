// 命令风险闸门（纯逻辑）：策略判定 → 沙箱 fail-closed → 联网档路由。
// 从 doAgentRun.decide 拆出；审批、钩子、审计等副作用仍留在 index.js。

const { evaluateParsed } = require('./command-policy')

function evaluateCommandGate({
  name,
  riskLevel,
  commandPolicy,
  parsed = null,
  sandboxEnabled = false,
  sandboxUsable = false,
  netEnabled = false,
  netUsable = false,
  networkOnly = false
}) {
  let risk = riskLevel
  let policyEval = null
  let policyForcedPrompt = false
  let commandRoute = 'offline'
  let forbiddenMessage = null

  if (name !== 'run_command') {
    return { risk, policyEval, policyForcedPrompt, commandRoute, forbiddenMessage }
  }

  policyEval = evaluateParsed(parsed, commandPolicy)
  if (policyEval.decision === 'forbidden') {
    forbiddenMessage = policyEval.justification
      ? `命令策略禁止：${policyEval.justification}`
      : '命令策略禁止执行该命令'
    return { risk: 'destructive', policyEval, policyForcedPrompt, commandRoute, forbiddenMessage }
  }
  if (policyEval.encoded) risk = 'destructive'
  else if (policyEval.decision === 'prompt') {
    risk = 'destructive'
    policyForcedPrompt = true
  } else if (policyEval.decision === 'allow' && risk !== 'destructive') {
    // allow 只在已有可执行档位内免确认；destructive 仍保持逐次确认。
    risk = 'routine'
  }

  // 阶段 1/2 fail closed：命令沙箱已启用但不可用时，run_command 一律升到
  // destructive（逐次确认），绝不在“期望沙箱”的状态下静默放行。
  if (sandboxEnabled && risk !== 'destructive' && !sandboxUsable) {
    risk = 'destructive'
  }

  // 阶段 3 联网档：联网预判命中且非破坏性时路由到联网沙箱账号；
  // 联网账号可用时降回 side_effect，否则保持 destructive 逐次确认。
  if (netEnabled && networkOnly) {
    commandRoute = 'net'
    if (netUsable && risk === 'destructive' && !policyForcedPrompt) {
      risk = 'side_effect'
    }
  }

  return { risk, policyEval, policyForcedPrompt, commandRoute, forbiddenMessage }
}

module.exports = { evaluateCommandGate }
