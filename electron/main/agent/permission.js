// 四级权限模型的唯一定义（落地方案《四级权限模型落地方案-2026-11-27》§5.1）。
//
// 四级模式与输入区菜单一一对应；本文件是纯函数、无依赖，
// 主进程判定层、store 层与数据迁移共用，避免多处副本回退值不一致。
const PERMISSION_MODES = ['plan', 'confirm', 'autonomous', 'full']

// 数字越小越严格；求交与钳制取更小的一方。
const PERMISSION_RANK = { plan: 0, confirm: 1, autonomous: 2, full: 3 }

// 旧枚举 → 新模式。旧 autonomous 与新值在运行时无法区分，只能由 schema v21
// 数据迁移改写，故不列入（残留值按 confirm 处理，保持确认强度不放大）。
const LEGACY_PERMISSION_MODES = { default: 'confirm', readonly: 'plan' }

const MODE_SET = Object.freeze(Object.fromEntries(PERMISSION_MODES.map((mode) => [mode, true])))
const LEGACY_SET = Object.freeze({ ...LEGACY_PERMISSION_MODES })

// 归一化：合法值原样返回；旧值按映射收敛；其余（undefined、原型键等）一律回退。
// 用 Object.hasOwn 查表，避免 obj[value] 取到 constructor 这类原型属性。
function normalizePermission(value, fallback = 'confirm') {
  if (typeof value === 'string') {
    if (Object.hasOwn(MODE_SET, value)) return value
    if (Object.hasOwn(LEGACY_SET, value)) return LEGACY_SET[value]
  }
  return fallback
}

// 求交/钳制：取更严格的一方；非法输入先归一化（默认 confirm），不会放大。
function stricterPermission(a, b) {
  const first = normalizePermission(a)
  const second = normalizePermission(b)
  return PERMISSION_RANK[first] <= PERMISSION_RANK[second] ? first : second
}

// 工具风险级。destructive 没有原生工具，仅由 guard.escalateRisk（破坏性黑名单，或
// 阶段 0 的出界预判：联网/写授权目录外/提权/编码）从 run_command 命令文本提升而来。
const RISK_LEVELS = ['readonly', 'routine', 'side_effect', 'destructive']

// 计划模式拒绝非只读工具时：审计里的错误文案与回传给模型的提示（落地方案 §5.4）。
const PLAN_DENY_ERROR = '授权拒绝: 计划模式不允许产生副作用的操作'
const PLAN_DENY_MESSAGE =
  '计划模式下该操作被拒绝：计划模式只做分析与规划，不修改文件、不执行命令。请先输出实施计划并结束本轮；需要实际执行时，提示用户在输入区切换到「变更前确认」「自主模式」或「完全访问」。'

// 三态裁定（落地方案 §4.2 矩阵）：
// 'auto' 直接执行；'confirm' 逐次确认；'deny' 直接拒绝（仅计划模式）。
// 旧布尔函数表达不了「拒绝」，是计划模式被迫等同变更前确认的根因。
function decideToolPermission({ permission, toolName, riskLevel }) {
  const risk = RISK_LEVELS.includes(riskLevel) ? riskLevel : 'side_effect'
  if (risk === 'readonly') return 'auto'
  const mode = normalizePermission(permission)
  if (mode === 'plan') return 'deny'
  if (mode === 'confirm') return 'confirm'
  if (toolName === 'run_plan_confirm' || risk === 'destructive') return 'confirm'
  if (mode === 'full') return 'auto'
  return risk === 'routine' ? 'auto' : 'confirm'
}

module.exports = {
  PERMISSION_MODES,
  PERMISSION_RANK,
  LEGACY_PERMISSION_MODES,
  normalizePermission,
  stricterPermission,
  RISK_LEVELS,
  PLAN_DENY_ERROR,
  PLAN_DENY_MESSAGE,
  decideToolPermission
}
