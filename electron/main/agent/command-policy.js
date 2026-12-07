// 命令策略：argv 前缀规则 + 三态决策（allow/prompt/forbidden）。
// 规则只收紧或在已有可执行档位内免确认；不允许绕过 destructive/plan。
// 用户规则优先于内置默认规则；任一规则集解析失败则整份不使用，回退默认/正则。

const { basename } = require('./command-parser')

const DECISION_RANK = { none: 0, allow: 1, prompt: 2, forbidden: 3 }

// 内置默认只做“提示”，不默认 allow：避免把 git status 之类的命令在恶意仓库里
// 静默自动执行（core.fsmonitor 等钩子仍可能产生副作用）。用户可自行追加 allow。
const DEFAULT_RULES = [
  {
    id: 'default-git-reset',
    match: ['git', 'reset'],
    decision: 'prompt',
    justification: 'reset 可能丢弃工作区改动'
  },
  {
    id: 'default-git-clean',
    match: ['git', 'clean'],
    decision: 'prompt',
    justification: 'clean 会删除未跟踪文件'
  }
]

function normalizeDecision(value) {
  const text = String(value || '').toLowerCase()
  if (text === 'allow') return 'allow'
  if (text === 'prompt') return 'prompt'
  if (text === 'forbidden' || text === 'forbid' || text === 'deny') return 'forbidden'
  return null
}

function normalizeRule(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `规则 ${index + 1} 必须是对象` }
  }
  const match = raw.match || raw.pattern
  if (!Array.isArray(match) || !match.length) {
    return { error: `规则 ${index + 1} 缺少 match 数组` }
  }
  const tokens = []
  for (const token of match) {
    if (typeof token !== 'string' && typeof token !== 'number') {
      return { error: `规则 ${index + 1} 的 match 只能是字符串` }
    }
    const text = String(token)
    if (!text) return { error: `规则 ${index + 1} 的 match 含空 token` }
    tokens.push(text)
  }
  const star = tokens.indexOf('*')
  if (star >= 0 && star !== tokens.length - 1) {
    return { error: `规则 ${index + 1} 的 * 只能出现在末尾` }
  }
  const decision = normalizeDecision(raw.decision)
  if (!decision) return { error: `规则 ${index + 1} 的 decision 必须是 allow/prompt/forbidden` }
  const id = String(raw.id || `rule-${index + 1}`).slice(0, 80)
  return {
    rule: {
      id,
      match: tokens,
      decision,
      justification: String(raw.justification || raw.reason || '').slice(0, 300)
    }
  }
}

function loadPolicy(raw) {
  if (raw == null || raw === '') return { rules: [], defaults: DEFAULT_RULES, errors: [] }
  let parsed = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return {
        rules: [],
        defaults: DEFAULT_RULES,
        errors: [`策略 JSON 无效：${String((error && error.message) || error).slice(0, 200)}`]
      }
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.rules)
      ? parsed.rules
      : null
  if (!list) {
    return { rules: [], defaults: DEFAULT_RULES, errors: ['策略缺少 rules 数组'] }
  }
  const rules = []
  const errors = []
  list.forEach((item, index) => {
    const normalized = normalizeRule(item, index)
    if (normalized.error) errors.push(normalized.error)
    else rules.push(normalized.rule)
  })
  if (errors.length) return { rules: [], defaults: DEFAULT_RULES, errors }
  return { rules, defaults: DEFAULT_RULES, errors: [] }
}

function matchPrefix(argv, pattern) {
  if (!Array.isArray(argv) || !argv.length) return false
  const tokens = argv.map((token) => String(token).toLowerCase())
  const wanted = pattern.map((token) => String(token).toLowerCase())
  const head = wanted[0]
  if (!head) return false
  const pathLike = head.includes('\\') || head.includes('/')
  if (pathLike) {
    if (tokens[0] !== head) return false
  } else if (basename(tokens[0]) !== head) {
    return false
  }
  for (let index = 1; index < wanted.length; index += 1) {
    if (wanted[index] === '*') return true
    if (tokens[index] !== wanted[index]) return false
  }
  return true
}

function bestMatch(argv, rules) {
  let best = null
  for (const rule of rules || []) {
    if (!matchPrefix(argv, rule.match)) continue
    if (!best) {
      best = rule
      continue
    }
    const rank = DECISION_RANK[rule.decision] - DECISION_RANK[best.decision]
    if (rank > 0) best = rule
    else if (rank === 0 && rule.match.length > best.match.length) best = rule
    else if (rank === 0 && rule.match.length === best.match.length && rule.id < best.id) best = rule
  }
  return best
}

// 用户规则优先；没有命中时再看默认规则。这样用户能显式覆盖默认 prompt。
function evaluateParsed(parsed, policy = {}) {
  if (!parsed || parsed.ok !== true) {
    return {
      decision: 'none',
      ruleId: null,
      justification: '',
      parseStatus: 'fallback',
      encoded: !!(parsed && parsed.encoded)
    }
  }
  const commands = Array.isArray(parsed.commands) ? parsed.commands : []
  const userRules = Array.isArray(policy.rules) ? policy.rules : []
  const defaults = Array.isArray(policy.defaults) ? policy.defaults : DEFAULT_RULES
  let best = null
  let fromUser = false
  for (const command of commands) {
    const argv = Array.isArray(command && command.argv) ? command.argv : []
    const userHit = bestMatch(argv, userRules)
    const hit = userHit || bestMatch(argv, defaults)
    if (!hit) continue
    const rank = DECISION_RANK[hit.decision]
    const bestRank = best ? DECISION_RANK[best.decision] : -1
    if (rank > bestRank || (rank === bestRank && userHit && !fromUser)) {
      best = hit
      fromUser = !!userHit
    }
  }
  if (!best) {
    return {
      decision: 'none',
      ruleId: null,
      justification: '',
      parseStatus: parsed && parsed.ok ? 'ok' : 'fallback',
      encoded: !!(parsed && parsed.encoded)
    }
  }
  return {
    decision: best.decision,
    ruleId: best.id,
    justification: best.justification,
    parseStatus: parsed && parsed.ok ? 'ok' : 'fallback',
    encoded: !!(parsed && parsed.encoded),
    source: fromUser ? 'user' : 'default'
  }
}

module.exports = {
  DECISION_RANK,
  DEFAULT_RULES,
  normalizeRule,
  loadPolicy,
  matchPrefix,
  bestMatch,
  evaluateParsed
}
