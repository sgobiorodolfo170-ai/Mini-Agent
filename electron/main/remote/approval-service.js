const crypto = require('node:crypto')
const { broadcast } = require('../notify')
const { canonicalJson, remoteError, transaction, audit } = require('./protocol')

const SCOPES = ['once', 'session', 'project', 'rule']
const SCOPE_TTL = {
  session: 12 * 60 * 60 * 1000,
  project: 30 * 24 * 60 * 60 * 1000,
  rule: 365 * 24 * 60 * 60 * 1000
}

function baseScopeKey(name, canonicalArgs) {
  return crypto.createHash('sha256').update(`${name}\0${canonicalArgs}`).digest('hex')
}

function createApprovalService({ db, timeoutMs = 300000, events = null }) {
  const waiters = new Map()
  const timers = new Map()

  function finish(id, status, actor, scope = 'once') {
    const entry = waiters.get(id)
    if (!entry) return false
    waiters.delete(id)
    clearTimeout(timers.get(id))
    timers.delete(id)
    entry.resolve({
      allow: status === 'approved',
      remember: status === 'approved' && scope !== 'once',
      scope,
      timedOut: status === 'expired',
      confirmedBy: status === 'approved' ? actor : status
    })
    return true
  }

  function cancelRun(runId, _reason = 'stopped') {
    for (const [id, entry] of waiters) {
      if (entry.runId !== runId) continue
      finish(id, 'cancelled', 'system', 'once')
    }
  }

  function findReusable({ scopeKey, conversationId, projectId, now, policyRuleId }) {
    const rows = db
      .prepare(
        `SELECT * FROM agent_approvals
         WHERE status='approved' AND revoked_at IS NULL AND expires_at>?
           AND scope IN ('session','project','rule') AND scope_key=?
         ORDER BY decided_at DESC LIMIT 20`
      )
      .all(now, scopeKey)
    for (const row of rows) {
      if (row.scope === 'session' && row.conversation_id === conversationId) return row
      if (row.scope === 'project' && projectId && row.project_id === projectId) return row
      if (row.scope === 'rule' && policyRuleId && scopeKey === `rule:${policyRuleId}`) return row
    }
    return null
  }

  function respond({
    approvalId,
    decision,
    actor = 'desktop',
    deviceId = null,
    expectedVersion,
    reason = '',
    scope = 'once'
  }) {
    if (!['approved', 'rejected'].includes(decision))
      throw remoteError('INVALID_MESSAGE', '审批决定无效')
    if (!SCOPES.includes(scope)) throw remoteError('INVALID_MESSAGE', '审批作用域无效')
    return transaction(db, () => {
      const row = db.prepare('SELECT * FROM agent_approvals WHERE approval_id=?').get(approvalId)
      if (!row) throw remoteError('NOT_FOUND', '审批不存在', 404)
      if (row.status !== 'pending') throw remoteError('APPROVAL_ALREADY_DECIDED', '审批已处理', 409)
      if (row.expires_at <= Date.now()) {
        db.prepare(
          "UPDATE agent_approvals SET status='expired',version=version+1 WHERE approval_id=? AND status='pending'"
        ).run(approvalId)
        finish(approvalId, 'expired', actor, 'once')
        throw remoteError('APPROVAL_EXPIRED', '审批已过期', 410)
      }
      if (expectedVersion !== undefined && row.version !== expectedVersion)
        throw remoteError('VERSION_CONFLICT', '审批已变化，请刷新', 409)
      const run = db.prepare('SELECT status FROM agent_runs WHERE id=?').get(row.run_id)
      const control = db
        .prepare('SELECT control_state FROM remote_run_controls WHERE run_id=?')
        .get(row.run_id)
      if (
        !run ||
        [
          'done',
          'stopped',
          'error',
          'max_steps',
          'transferred',
          'interrupted',
          'truncated'
        ].includes(run.status) ||
        (control && ['paused', 'stop_requested'].includes(control.control_state))
      ) {
        throw remoteError('STATE_CONFLICT', '任务当前状态不允许审批', 409)
      }
      if (scope === 'rule' && !String(row.scope_key || '').startsWith('rule:')) {
        throw remoteError('INVALID_SCOPE', '该审批没有可持久化的策略规则', 409)
      }
      const now = Date.now()
      const expiresAt =
        scope === 'once' ? row.expires_at : now + (SCOPE_TTL[scope] || SCOPE_TTL.session)
      const r = db
        .prepare(
          `UPDATE agent_approvals SET status=?,version=version+1,decided_by=?,decided_at=?,decision_reason=?,
           scope=?,expires_at=?
           WHERE approval_id=? AND status='pending' AND version=?`
        )
        .run(
          decision,
          actor,
          now,
          String(reason).slice(0, 300),
          scope,
          expiresAt,
          approvalId,
          row.version
        )
      if (!r.changes) throw remoteError('APPROVAL_ALREADY_DECIDED', '审批已处理', 409)
      audit(db, {
        deviceId,
        actor,
        action: 'approval.respond',
        targetId: approvalId,
        result: decision,
        detail: { scope }
      })
      if (events)
        events.record({
          type: 'approval.decided',
          conversationId: row.conversation_id,
          runId: row.run_id,
          payload: {
            approvalId,
            decision,
            decidedBy: actor,
            scope,
            version: row.version + 1
          }
        })
      finish(approvalId, decision, actor, scope)
      return { ok: true, approvalId, decision, scope, version: row.version + 1 }
    })
  }

  function decide({
    runId,
    conversationId,
    projectId = null,
    name,
    args,
    scopeArgs = null,
    riskLevel,
    scopeKey = null,
    policyRuleId = null
  }) {
    const approvalId = crypto.randomUUID()
    const now = Date.now()
    const canonicalArgs = canonicalJson(args)
    const canonicalScopeArgs = scopeArgs ? canonicalJson(scopeArgs) : canonicalArgs
    const argsHash = crypto
      .createHash('sha256')
      .update(`${name}\0${runId}\0${canonicalArgs}`)
      .digest('hex')
    const baseKey = scopeKey || baseScopeKey(name, canonicalScopeArgs)

    const reusable = findReusable({
      scopeKey: baseKey,
      conversationId,
      projectId,
      now,
      policyRuleId
    })
    if (reusable) {
      return Promise.resolve({
        allowed: true,
        remember: true,
        scope: reusable.scope,
        confirmedBy: `approval:${reusable.scope}`,
        approvalId: reusable.approval_id
      })
    }

    db.prepare(
      `INSERT INTO agent_approvals(approval_id,run_id,conversation_id,project_id,tool,canonical_args,
        args_hash,risk_level,scope,scope_key,created_at,expires_at,status)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending')`
    ).run(
      approvalId,
      runId,
      conversationId,
      projectId,
      name,
      canonicalArgs,
      argsHash,
      riskLevel,
      'once',
      baseKey,
      now,
      now + timeoutMs
    )
    if (events)
      events.record({
        type: 'approval.requested',
        conversationId,
        runId,
        payload: {
          approvalId,
          tool: name,
          argsSummary: canonicalArgs.slice(0, 4000),
          riskLevel,
          policyRuleId,
          scopeKey: baseKey,
          expiresAt: now + timeoutMs,
          version: 1
        }
      })
    return new Promise((resolve) => {
      waiters.set(approvalId, { runId, resolve })
      const timer = setTimeout(() => {
        try {
          const r = db
            .prepare(
              "UPDATE agent_approvals SET status='expired',version=version+1 WHERE approval_id=? AND status='pending'"
            )
            .run(approvalId)
          if (r.changes) finish(approvalId, 'expired', 'timeout', 'once')
          broadcast('agent:confirmTimeout', { requestId: approvalId, runId, tool: name })
        } catch {
          /* 下次访问时按过期拒绝 */
        }
      }, timeoutMs)
      if (timer.unref) timer.unref()
      timers.set(approvalId, timer)
      broadcast('agent:confirm', {
        requestId: approvalId,
        runId,
        conversationId,
        projectId,
        tool: name,
        args,
        riskLevel,
        policyRuleId,
        scopeKey: baseKey,
        summary: `${name}: ${canonicalArgs.slice(0, 300)}`
      })
    }).then((result) => {
      const row = db.prepare('SELECT * FROM agent_approvals WHERE approval_id=?').get(approvalId)
      if (row && row.status === 'approved' && row.args_hash !== argsHash) {
        db.prepare(
          "UPDATE agent_approvals SET status='superseded',version=version+1 WHERE approval_id=?"
        ).run(approvalId)
        return { allowed: false, confirmedBy: 'superseded' }
      }
      return {
        allowed: result.allow,
        remember: result.remember,
        scope: result.scope,
        confirmedBy: result.confirmedBy,
        timedOut: result.timedOut
      }
    })
  }

  function listScopes() {
    const now = Date.now()
    return db
      .prepare(
        `SELECT approval_id, run_id, conversation_id, project_id, tool, scope, scope_key,
                decided_by, decided_at, expires_at, revoked_at
         FROM agent_approvals
         WHERE status='approved' AND scope IN ('session','project','rule')
           AND revoked_at IS NULL AND expires_at>?
         ORDER BY decided_at DESC`
      )
      .all(now)
  }

  function revoke(approvalId, actor = 'desktop') {
    const row = db.prepare('SELECT * FROM agent_approvals WHERE approval_id=?').get(approvalId)
    if (!row) throw remoteError('NOT_FOUND', '审批不存在', 404)
    if (row.scope === 'once') throw remoteError('INVALID_SCOPE', '一次性审批无需撤销', 409)
    if (row.revoked_at) return { ok: true, approvalId, alreadyRevoked: true }
    const now = Date.now()
    db.prepare('UPDATE agent_approvals SET revoked_at=?,decision_reason=? WHERE approval_id=?').run(
      now,
      'revoked',
      approvalId
    )
    audit(db, {
      actor,
      action: 'approval.revoke',
      targetId: approvalId,
      result: 'revoked'
    })
    return { ok: true, approvalId, revokedAt: now }
  }

  function grantedPaths({ conversationId, projectId, now = Date.now() } = {}) {
    const rows = db
      .prepare(
        `SELECT * FROM agent_approvals
         WHERE status='approved' AND revoked_at IS NULL AND expires_at>?
           AND tool='permission:path' AND scope IN ('session','project')
         ORDER BY decided_at DESC`
      )
      .all(now)
    const paths = []
    const seen = new Set()
    for (const row of rows) {
      if (row.scope === 'session' && row.conversation_id !== conversationId) continue
      if (row.scope === 'project' && (!projectId || row.project_id !== projectId)) continue
      let args
      try {
        args = JSON.parse(row.canonical_args)
      } catch {
        continue
      }
      const value = String((args && (args.path || args.value)) || '')
      if (!value) continue
      const key = value.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      paths.push(value)
    }
    return paths
  }

  function get(approvalId) {
    return db.prepare('SELECT * FROM agent_approvals WHERE approval_id=?').get(approvalId)
  }

  return { decide, respond, cancelRun, listScopes, revoke, grantedPaths, get }
}

module.exports = { SCOPES, SCOPE_TTL, baseScopeKey, createApprovalService }
