// 隐私扫描：导出前找"不该出现在分享件里"的东西。
//
// 只在文本上扫（源码、CSS、SVG），不在 base64 上扫——base64 里恰好出现 `AKIA` 或
// `localhost` 是常见假阳性，扫了只会逼用户点"仍然导出"，把检查变成噪音。
//
// 命中即整份拒绝；用户显式确认后带 allowSensitive 重试。样例一律掩码，日志里不留密钥。
const MAX_ISSUES = 8

const RULES = [
  {
    rule: 'machine-path',
    // C:\Users\... / C:/Users/... / UNC \\host\share；前面不能紧跟字母（否则 http:// 里的 `p:/` 也算）。
    pattern: /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/][^\s<>"']*|\\\\[A-Za-z0-9._-]+[\\/][^\s<>"']*)/g,
    label: '本机路径'
  },
  {
    rule: 'unix-home-path',
    pattern: /\/(?:home|Users)\/[A-Za-z0-9._-]+\/[^\s<>"']*/g,
    label: '本机用户目录'
  },
  {
    rule: 'file-url',
    pattern: /file:\/\/\/?[^\s<>"')]+/gi,
    label: 'file: 地址'
  },
  {
    rule: 'localhost',
    pattern: /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s<>"')]*)?/gi,
    label: '本机服务地址'
  },
  {
    rule: 'private-ip',
    pattern:
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d{2,5})?\b/g,
    label: '内网地址'
  },
  {
    rule: 'secret-token',
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    label: '密钥'
  },
  {
    rule: 'private-key',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
    label: '私钥'
  },
  {
    rule: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
    label: 'Bearer 令牌'
  },
  {
    rule: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    label: 'JWT'
  },
  {
    rule: 'credential-assignment',
    // apiKey = "xxx" / password: 'xxx' —— 只看有引号且长度足够的，避免误报空值示例。
    pattern: /\b(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*(["'])([^"'\s]{8,})\1/gi,
    label: '疑似硬编码凭据'
  }
]

function lineOf(text, index) {
  return String(text).slice(0, Math.max(0, index)).split('\n').length
}

/** 掩码：只留首尾，够定位不够抄走。 */
function mask(value) {
  const text = String(value == null ? '' : value)
  if (text.length <= 8) return text.replace(/[A-Za-z0-9]/g, '*').slice(0, 4) || '***'
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

/**
 * 扫描一段文本。`source` 只用于问题归类（页面 / 资源文件名），不参与判定。
 * 返回 { issues, clean }；issues 每条带 rule/label/line/sample(已掩码)。
 */
function scan(text, { source = '' } = {}) {
  const input = String(text == null ? '' : text)
  const issues = []
  if (!input) return { issues, clean: true }
  for (const definition of RULES) {
    definition.pattern.lastIndex = 0
    let match
    while ((match = definition.pattern.exec(input)) !== null) {
      const hit = match[2] !== undefined && match[1] && match[2] ? match[2] : match[0]
      issues.push({
        rule: definition.rule,
        label: definition.label,
        line: lineOf(input, match.index),
        source: source || 'index.html',
        sample: mask(hit)
      })
      if (issues.length >= MAX_ISSUES) break
      // 零宽匹配保护：正则都要求至少 1 个字符，这里只是兜底
      if (definition.pattern.lastIndex === match.index) definition.pattern.lastIndex += 1
    }
    if (issues.length >= MAX_ISSUES) break
  }
  issues.sort((a, b) => a.line - b.line)
  return { issues, clean: issues.length === 0 }
}

function describe(issues) {
  const seen = new Set()
  const lines = []
  for (const issue of issues || []) {
    const key = `${issue.source}:${issue.rule}:${issue.line}`
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(
      `${issue.source} 第 ${issue.line} 行：${issue.label || issue.rule}（${issue.sample}）`
    )
    if (lines.length >= 4) break
  }
  return lines.join('；')
}

module.exports = { MAX_ISSUES, RULES, scan, describe, mask }
