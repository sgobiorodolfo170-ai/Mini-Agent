// Run 终态收口（纯逻辑）：空交付判定、停止/移交优先级、工作区验收与封存失败。
// 数据库写入、事件广播等副作用仍留在 index.js。

function resolveRunStatus({ status, finalContent, transferred = false, stopped = false }) {
  const hasDeliverable = String(finalContent || '').trim().length > 0
  // 空输出不得算作成功：done 但无有效内容 → error。
  const emptyResult = status === 'done' && !hasDeliverable
  const effective = emptyResult ? 'error' : status
  return {
    status: transferred ? 'transferred' : stopped ? 'stopped' : effective,
    emptyResult,
    hasDeliverable
  }
}

function applyVerification({ status, finalContent, verification }) {
  if (status !== 'done' || !verification || verification.status === 'passed') {
    return { status, finalContent, failed: false }
  }
  return {
    status: 'error',
    finalContent: `${finalContent}\n\n> ⚠ 工作区验收失败：${verification.reason}`,
    failed: true
  }
}

function applySeal({ status, finalContent, sealed }) {
  if (status !== 'done' || !sealed || sealed.status === 'sealed') {
    return { status, finalContent, failed: false }
  }
  return {
    status: 'error',
    finalContent: `${finalContent}\n\n> ⚠ 工作区成果封存失败：${sealed.reason}`,
    failed: true
  }
}

function terminalReason({ verificationFailed, artifactSealFailed, failureReason, stopReason }) {
  if (verificationFailed) return 'workspace_verification_failed'
  if (artifactSealFailed) return 'artifact_seal_failed'
  return failureReason || stopReason || null
}

module.exports = { resolveRunStatus, applyVerification, applySeal, terminalReason }
