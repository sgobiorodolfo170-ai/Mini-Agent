// 命令预审（E4 auto_review）：给「策略无法判定、已升级为逐次确认」的 run_command
// 加一道模型复核。它不是权限后门：
//   - 只在沙箱开启且可用、命令确实会进入沙箱时运行；
//   - 不覆盖策略 forbidden、编码载荷、提权、破坏性黑名单；
//   - 只有预审明确返回 allow 才降回 side_effect（仍受沙箱 OS 边界约束），
//     其余（ask / 解析失败 / 调用失败）一律保持人工确认。
// 预审结果只用于这一次调用，不写入长期授权。
const MAX_COMMAND_CHARS = 4000

function buildReviewMessages({ command, cwd, dirs, route }) {
  const network =
    route === 'net'
      ? '联网档：命令只能经本机域名白名单代理访问清单内域名，直连与清单外域名会被阻断。'
      : '离线档：命令完全没有网络出口。'
  const system = [
    '你是 Windows 命令执行的沙箱安全预审员。命令将在低权限沙箱账号内执行，',
    '授权目录内可写、.git 只读、目录外写入被 ACL 拒绝；沙箱可用性由系统保证。',
    '你的任务：判断这条命令是否可以在沙箱内自动执行，不需要人工确认。',
    '严格只输出 JSON：{"decision":"allow"|"ask","reason":"不超过80字"}',
    '必须输出 ask 的情况：删除/覆盖用户数据、修改系统配置/注册表/服务/计划任务、',
    '提权或绕过权限、读取或外传凭据/密钥、命令被编码或混淆、目标路径明显在授权目录外、',
    '需要联网但联网档不可用、以及任何你不确定的场景。',
    '只有命令效果明确局限在授权目录或只读查询且风险很低时，才允许 allow。'
  ].join('\n')
  const user = [
    `命令：\n${String(command || '').slice(0, MAX_COMMAND_CHARS)}`,
    `工作目录：${cwd || '(未提供)'}`,
    `授权目录：${(Array.isArray(dirs) ? dirs : []).join('；') || '(无)'}`,
    network
  ].join('\n\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ]
}

function parseReview(raw) {
  const text = String(raw || '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const value = JSON.parse(text.slice(start, end + 1))
    const decision = value && value.decision
    if (decision !== 'allow' && decision !== 'ask') return null
    return {
      decision,
      reason: String((value && value.reason) || '').slice(0, 300)
    }
  } catch {
    return null
  }
}

/**
 * @param deps {{ dbm, repos, scheduler, chatOnce, resolveModel, decryptSecret }}
 * @returns {Promise<{ok:boolean, decision:'allow'|'ask', reason:string, source:string}>}
 */
async function reviewCommand(deps, { conversationId, command, cwd, dirs, route } = {}) {
  const text = String(command || '')
  if (!text.trim()) return { ok: false, decision: 'ask', reason: '空命令', source: 'guard' }
  if (text.length > MAX_COMMAND_CHARS) {
    return { ok: false, decision: 'ask', reason: '命令过长，未预审', source: 'guard' }
  }
  const { dbm, repos, scheduler, chatOnce, resolveModel, decryptSecret } = deps
  const db = dbm.get()
  let provider = null
  let model = null
  try {
    const resolved = resolveModel(db, conversationId)
    provider = resolved.provider
    model = resolved.model
  } catch {
    return { ok: false, decision: 'ask', reason: '没有可用模型', source: 'unavailable' }
  }
  if (!provider || !model) {
    return { ok: false, decision: 'ask', reason: '没有可用模型', source: 'unavailable' }
  }
  const keyRows = repos.listAllKeysWithSecret(db).filter((k) => k.providerId === provider.id)
  if (!keyRows.length) {
    return { ok: false, decision: 'ask', reason: '供应商没有可用 Key', source: 'unavailable' }
  }
  const key = scheduler.pickKey(keyRows, provider.rotation_strategy, [], Date.now())
  if (!key) return { ok: false, decision: 'ask', reason: '没有可用 Key', source: 'unavailable' }

  try {
    const result = await chatOnce(
      {
        baseUrl: provider.base_url,
        apiKey: await decryptSecret(key.secretEnc),
        payload: {
          model,
          messages: buildReviewMessages({ command: text, cwd, dirs, route }),
          stream: false
        },
        protocol: provider.protocol
      },
      { signal: AbortSignal.timeout(20000) }
    )
    const parsed = parseReview(result && result.content)
    if (!parsed) {
      return { ok: false, decision: 'ask', reason: '预审输出无法解析', source: 'parse' }
    }
    return { ok: true, decision: parsed.decision, reason: parsed.reason, source: 'model' }
  } catch (error) {
    return {
      ok: false,
      decision: 'ask',
      reason: `预审调用失败: ${String((error && error.message) || error).slice(0, 120)}`,
      source: 'error'
    }
  }
}

module.exports = { reviewCommand, buildReviewMessages, parseReview, MAX_COMMAND_CHARS }
