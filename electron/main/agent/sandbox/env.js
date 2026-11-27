// 命令沙箱 · 阶段 0：子进程环境白名单
// （docs/项目沙箱机制引入方案-2026-11-28.md §3.1 env.js，D1–D7 已拍板 2026-11-28）。
//
// run_command 的子进程不再继承完整环境：当前进程里的 API Key、会话令牌等
// 敏感变量会被命令及其输出直接读到（黑名单与确认卡都拦不住「合法命令读环境」）。
// 对齐 Codex 的 shell_environment_policy 思路：白名单起步 + 敏感命名一律丢弃。
// 白名单只保留 PowerShell 与常见开发命令（git / npm / node）所需的基础变量。

const ENV_ALLOW = new Set([
  'path',
  'pathext',
  'systemroot',
  'windir',
  'systemdrive',
  'comspec',
  'temp',
  'tmp',
  'psmodulepath',
  'userprofile',
  'username',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'programfiles',
  'programfiles(x86)',
  'programw6432',
  'programdata',
  'allusersprofile',
  'public',
  'os',
  'computername',
  'number_of_processors',
  'processor_architecture',
  'processor_identifier',
  'processor_level',
  'processor_revision'
])

// 名字带敏感词的一律丢弃：对白名单内变量同样生效，防止未来扩充白名单时带入。
const SENSITIVE_NAME_PATTERN = /key|secret|token|password|passwd|credential|auth|cookie|session/i

// 生成子进程环境：只保留白名单内、且命名不含敏感词的字符串变量。
// 误报方向与权限层同一纪律：多丢一个变量只会让命令行为不同（可发现、可修），不会放大权限。
function sanitizeChildEnv(source = process.env) {
  const out = {}
  const entries = source && typeof source === 'object' ? Object.entries(source) : []
  for (const [name, value] of entries) {
    if (typeof value !== 'string') continue
    if (!ENV_ALLOW.has(String(name).toLowerCase())) continue
    if (SENSITIVE_NAME_PATTERN.test(name)) continue
    out[name] = value
  }
  return out
}

module.exports = { sanitizeChildEnv, ENV_ALLOW, SENSITIVE_NAME_PATTERN }
