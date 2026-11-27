// 命令沙箱 · 阶段 0：出界预判
// （docs/项目沙箱机制引入方案-2026-11-28.md §3.3，D1–D7 已拍板 2026-11-28）。
//
// 在 OS 级沙箱执行器（阶段 1）落地之前，先把「联网 / 写授权目录外 / 提权 / 编码载荷」
// 四类出界命令从 side_effect 升到 destructive 档（= 任何可执行模式逐次确认），
// 补上破坏性黑名单覆盖不了的等价写法（git push / npm install / curl / runas 等）。
// 阶段 2 沙箱语义切换后，本预判转为「出界才弹卡」的出界定义本身。
//
// 纪律与黑名单一致：误报只会多一次确认，漏报维持现状、不放大。
// 本模块为纯函数：不做 realpath/fs 访问（命令文本里的路径可能尚不存在，
// 词典式比较即可满足启发式判定）。

// —— 联网类命令（含包管理器与 CLI 的联网子命令）——
const NETWORK_PATTERNS = [
  /\binvoke-webrequest\b/,
  /\binvoke-restmethod\b/,
  /\biwr\b/,
  /\birm\b/,
  /\bcurl\b/,
  /\bwget\b/,
  /\bstart-bitstransfer\b/,
  /\bnpm\s+(install|i|ci|add|update|uninstall|rm|publish)\b/,
  /\b(yarn|pnpm|bun)\s+(add|install|remove|update|publish)\b/,
  /\bpip3?\s+install\b/,
  /\bpython(\.exe)?\s+-m\s+pip\b/,
  /\bgit\s+(push|pull|fetch|clone|ls-remote|submodule\s+update)\b/,
  /\bgh\s+(pr|repo|issue|api|release|run|gist|auth)\b/,
  /\bwinget\s+(install|upgrade|uninstall)\b/,
  /\bssh\b/,
  /\bscp\b/,
  /\bsftp\b/
]

// —— 提权 ——
const ELEVATION_PATTERN = /\brunas\b|-verb\s+runas\b/

// —— 编码载荷（黑名单已覆盖嵌套 powershell -enc 形态，此处兜底直接形态）——
const ENCODED_PATTERN = /\s-enc(odedcommand)?\s+\S+/i

// —— 写语义（用于「写授权目录外」判定；删除类已由破坏性黑名单覆盖）——
const WRITE_VERB_PATTERN =
  /\b(set-content|add-content|clear-content|out-file|tee-object|new-item|new-itemproperty|new-service|move-item|copy-item|rename-item|rename-itemproperty|export-csv|export-clixml|export-json|compress-archive|expand-archive|mkdir|md|move|mv|ren|rename|attrib|icacls|cacls|takeown)\b|\breg\s+(add|load)\b|\bsc\s+create\b/
const REDIRECT_PATTERN = /\s>{1,2}\s*\S/

// 命令文本里的绝对路径候选（盘符或 UNC 开头；启发式，含空格/引号的路径可能截断）。
const ABSOLUTE_PATH_PATTERN = /(?:[a-z]:\\|\\\\)[^;|&<>"'\s]+/gi

function normalizeForCompare(value) {
  return String(value).toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '')
}

function pathInside(root, candidate) {
  const r = normalizeForCompare(root)
  const c = normalizeForCompare(candidate)
  if (!r) return false
  return c === r || c.startsWith(r + '\\')
}

// 写语义命中且存在「授权目录之外」的绝对路径候选 → 出界。
// 无授权目录信息（旧调用形态）时跳过本项：联网、提权、编码不依赖目录，始终生效。
function writesOutsideAuthorizedDirs(lowerCommand, authorizedDirs) {
  if (!Array.isArray(authorizedDirs) || !authorizedDirs.length) return false
  const roots = authorizedDirs.map(normalizeForCompare).filter(Boolean)
  if (!roots.length) return false
  const candidates = String(lowerCommand).match(ABSOLUTE_PATH_PATTERN) || []
  for (const raw of candidates) {
    const candidate = normalizeForCompare(raw.replace(/[),.;]+$/, ''))
    if (roots.some((root) => pathInside(root, candidate))) continue
    return true
  }
  return false
}

// 出界预判：命中返回原因标签（network / encoded / elevation / write-outside，
// 供注释、日志与测试断言使用），未命中返回 null。
function outboundReason(command, authorizedDirs) {
  const text = String(command || '')
  const lower = text.toLowerCase()
  for (const pattern of NETWORK_PATTERNS) if (pattern.test(lower)) return 'network'
  if (ENCODED_PATTERN.test(lower)) return 'encoded'
  if (ELEVATION_PATTERN.test(lower)) return 'elevation'
  if (WRITE_VERB_PATTERN.test(lower) || REDIRECT_PATTERN.test(text)) {
    if (writesOutsideAuthorizedDirs(lower, authorizedDirs)) return 'write-outside'
  }
  return null
}

module.exports = { outboundReason }
