<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ProviderSettings from '../components/settings/ProviderSettings.vue'
import UiIcon from '../components/UiIcon.vue'
import { useSettingsStore } from '../stores/settings'
import { useUiStore } from '../stores/ui'
import { useAutoUpdateStore } from '../stores/auto-update'

const settings = useSettingsStore()
const ui = useUiStore()
const autoUpdate = useAutoUpdateStore()

const sections = [
  { key: 'model', label: '模型服务', icon: 'provider' },
  { key: 'chat', label: '会话', icon: 'chat' },
  { key: 'models', label: '本地向量模型', icon: 'cluster' },
  { key: 'hotkeys', label: '快捷键', icon: 'keyboard' },
  { key: 'agent', label: '智能任务', icon: 'agent' },
  { key: 'browser', label: '浏览器', icon: 'globe' },
  { key: 'appearance', label: '外观', icon: 'theme' },
  { key: 'data', label: '数据', icon: 'db' },
  { key: 'logs', label: '运行日志', icon: 'terminal' }
]
// 当前分组持久在 ui.settingsSection
const section = computed({
  get: () => ui.settingsSection || 'model',
  set: (v) => (ui.settingsSection = v)
})

// ---------- 初始化同步（F09）：表单跟随 store 初始化完成再取值，避免默认值覆盖已存配置 ----------
const hotkeys = ref({ quick: 'Alt+Space', selection: 'Alt+Q', capture: 'Alt+S' })
const maxSteps = ref(15)
const contextBudget = ref('')
const mcpServersJson = ref('')
const mcpDiagnostics = ref([])
const mcpValidationError = ref('')
let mcpSaveSequence = 0
const hooksJson = ref('[]')
const execPolicyJson = ref('')
const execPolicyError = ref('')
const approvalScopes = ref([])
const approvalScopeError = ref('')
const approvalScopeBusy = ref('')
const approvalScopeLabel = { session: '本会话', project: '本项目', rule: '策略规则' }
const hookStages = ref(['session.send', 'run.start', 'run.end', 'tool.before', 'tool.after'])
const hookActions = ref(['notify', 'log', 'block'])
const hooksError = ref('')
const includeKeys = ref(false)
const browserEnabled = ref(true)
const browserAllowPrivateNetwork = ref(false)
const computerEnabled = ref(false)
const sandboxEnabled = ref(false)
const sandboxBusy = ref(false)
const sandboxInstalled = ref(false)
const sandboxHint = ref('')
const sandboxNetEnabled = ref(false)
const sandboxNetAllowlist = ref('')
const sandboxNetFirewallReady = ref(false)
const autoReviewEnabled = ref(false)

async function validateMcpConfiguration(raw) {
  if (!window.api.settings || !window.api.settings.validateMcp) {
    throw new Error('MCP 配置校验接口不可用')
  }
  const result = await window.api.settings.validateMcp(raw)
  if (!result || !Array.isArray(result.diagnostics) || typeof result.valid !== 'boolean') {
    throw new Error('MCP 配置校验结果无效')
  }
  return result
}

function showMcpDiagnostics(result) {
  mcpDiagnostics.value = result.diagnostics
  mcpValidationError.value = ''
}

async function syncFromStore() {
  hotkeys.value = { ...settings.hotkeys }
  maxSteps.value = Number(settings.settings.agentMaxSteps) || 15
  contextBudget.value =
    Number(settings.settings.agentContextBudget) > 0
      ? Number(settings.settings.agentContextBudget)
      : ''
  const raw = settings.settings.agentMcpServers
  const text = raw == null ? '' : String(raw)
  mcpServersJson.value = text
  browserEnabled.value = settings.settings.browserEnabled !== false
  browserAllowPrivateNetwork.value = settings.settings.browserAllowPrivateNetwork === true
  computerEnabled.value = settings.settings.computerUseEnabled === true
  // 命令沙箱（阶段 1）：开关与安装状态分离展示
  sandboxEnabled.value = settings.settings.agentCommandSandbox === 'on'
  sandboxNetEnabled.value = settings.settings.agentCommandSandboxNet === 'on'
  sandboxNetAllowlist.value =
    settings.settings.agentSandboxNetAllowlist == null
      ? ''
      : String(settings.settings.agentSandboxNetAllowlist)
  autoReviewEnabled.value = settings.settings.agentCommandAutoReview === 'on'
  refreshSandboxStatus()
  // 向量模型 CPU 占用档位：未设置或非法值回退最低档
  kbEmbedCpuLevel.value = ['low', 'mid', 'high'].includes(String(settings.settings.kbEmbedCpuLevel))
    ? String(settings.settings.kbEmbedCpuLevel)
    : 'low'
  execPolicyJson.value = settings.settings.agentExecPolicy || ''
  loadApprovalScopes()
  syncHooks()
  try {
    const result = await validateMcpConfiguration(raw)
    if (mcpServersJson.value === text) showMcpDiagnostics(result)
  } catch (e) {
    if (mcpServersJson.value === text) {
      mcpValidationError.value = '已保存的 MCP 配置无法校验：' + String((e && e.message) || e)
    }
  }
}

// 钩子配置以 JSON 数组存于 settings.agentHooks；界面只做格式化展示与校验
async function syncHooks() {
  try {
    const list = window.api.hooks ? await window.api.hooks.list() : []
    hooksJson.value = JSON.stringify(list, null, 2)
    hooksError.value = ''
    if (window.api.hooks && window.api.hooks.meta) {
      const meta = await window.api.hooks.meta()
      if (meta && meta.stages) hookStages.value = meta.stages
      if (meta && meta.actions) hookActions.value = meta.actions
    }
  } catch {
    hooksJson.value = '[]'
  }
}

function formatScopeExpiry(ts) {
  return new Date(Number(ts) || 0).toLocaleString()
}

async function loadApprovalScopes() {
  try {
    approvalScopes.value =
      window.api.agent && window.api.agent.approvalScopes
        ? await window.api.agent.approvalScopes()
        : []
    approvalScopeError.value = ''
  } catch (e) {
    approvalScopeError.value = String((e && e.message) || e)
  }
}

async function revokeApprovalScope(approvalId) {
  if (!approvalId || approvalScopeBusy.value) return
  approvalScopeBusy.value = approvalId
  try {
    await window.api.agent.revokeApproval(approvalId)
    await loadApprovalScopes()
    ui.toast('已撤销该审批作用域')
  } catch (e) {
    approvalScopeError.value = String((e && e.message) || e)
    ui.toast('撤销失败：' + approvalScopeError.value, 'error')
  } finally {
    approvalScopeBusy.value = ''
  }
}

async function saveExecPolicy() {
  const raw = execPolicyJson.value.trim()
  if (!raw) {
    execPolicyError.value = ''
    await settings.set('agentExecPolicy', null)
    return
  }
  try {
    JSON.parse(raw)
    const errors =
      window.api.agent && window.api.agent.validatePolicy
        ? await window.api.agent.validatePolicy(raw)
        : []
    if (errors.length) throw new Error(errors.slice(0, 3).join('；'))
    await settings.set('agentExecPolicy', raw)
    execPolicyError.value = ''
  } catch (e) {
    execPolicyError.value = String((e && e.message) || e)
    ui.toast('命令策略保存失败：' + execPolicyError.value, 'error')
  }
}

async function saveHooks() {
  try {
    const parsed = JSON.parse(hooksJson.value || '[]')
    if (!Array.isArray(parsed)) throw new Error('钩子配置必须是 JSON 数组')
    const saved = window.api.hooks ? await window.api.hooks.save(parsed) : parsed
    hooksJson.value = JSON.stringify(saved, null, 2)
    hooksError.value = ''
  } catch (e) {
    hooksError.value = String((e && e.message) || e)
    ui.toast('钩子保存失败：' + hooksError.value, 'error')
  }
}
onMounted(() => {
  if (settings.initialized) syncFromStore()
})
watch(
  () => settings.initialized,
  (v) => {
    if (v) syncFromStore()
  }
)

// ---------- 本地嵌入模型（知识库 RAG 本地向量） ----------
const kbEmbedCpuLevel = ref('low')
async function saveEmbedCpuLevel() {
  try {
    await settings.set('kbEmbedCpuLevel', kbEmbedCpuLevel.value)
    ui.toast('向量模型 CPU 占用档位已保存', 'success')
  } catch (e) {
    ui.toast('保存失败：' + String((e && e.message) || e), 'error')
  }
}
async function downloadPkg(p) {
  try {
    const r = await settings.downloadModel(p.id)
    if (!r.started) ui.toast('该模型已在下载中')
    else ui.toast(`开始下载「${p.model}（${p.quant === 'int8' ? '量化' : '非量化'}）」`)
  } catch (e) {
    ui.toast('下载失败：' + String((e && e.message) || e), 'error')
  }
}
async function removePkg(p) {
  const ok = await ui.confirm({
    title: '删除模型包',
    message: `删除本地模型「${p.model}（${p.quant === 'int8' ? '量化' : '非量化'}）」？`,
    impact: '使用该模型的知识库在重建索引或检索前需要重新下载。',
    confirmText: '删除'
  })
  if (!ok) return
  try {
    await settings.removeModel(p.id)
    ui.toast('模型包已删除', 'success')
  } catch (e) {
    ui.toast('删除失败：' + String((e && e.message) || e), 'error')
  }
}
function pkgProgress(p) {
  const pr = settings.modelProgress
  if (pr && pr.id === p.id && !pr.done && pr.status === 'downloading') {
    const pct = pr.totalBytes ? Math.round((pr.received / pr.totalBytes) * 100) : null
    return pct === null ? '下载中…' : `下载中 ${pct}%`
  }
  return null
}
function fmtSize(n) {
  if (!n) return ''
  return n >= 1024 * 1024 * 1024
    ? (n / 1024 ** 3).toFixed(1) + ' GB'
    : Math.max(1, Math.round(n / 1024 / 1024)) + ' MB'
}

// ---------- 快捷键 ----------
async function saveHotkeys() {
  try {
    const rep = await settings.saveHotkeys({ ...hotkeys.value })
    const bad = Object.entries(rep || {}).filter(([_k, v]) => !v.ok)
    if (bad.length)
      ui.toast('部分快捷键注册失败：' + bad.map(([k, v]) => `${k}(${v.reason})`).join('、'), 'warn')
  } catch (e) {
    ui.toast('保存失败：' + String((e && e.message) || e), 'error')
  }
}

// 编辑即保存：普通字段直接落库
function saveAgent() {
  settings.set('agentMaxSteps', Number(maxSteps.value) || 15)
  const budget = Number(contextBudget.value)
  settings.set('agentContextBudget', Number.isFinite(budget) && budget > 0 ? budget : '')
}
function mcpDiagnosticText(d) {
  const codes = {
    invalid_json: '非法 JSON',
    invalid_root: '根配置无效',
    invalid_name: '服务器名称无效',
    invalid_entry: '服务器配置无效',
    invalid_command: 'command 无效',
    invalid_args: 'args 无效',
    invalid_sandbox: 'sandbox 必须是布尔值'
  }
  const target = d.name ? `服务器「${d.name}」：` : ''
  const arg = Number.isInteger(d.index) ? `args[${d.index}] ` : ''
  return `${codes[d.code] || d.code || '配置无效'}${target}${arg}${d.reason || ''}`
}

// 保存前统一走主进程详细校验；无效草稿保留在输入框中，但绝不落库。
async function saveMcpServers() {
  const sequence = ++mcpSaveSequence
  const draft = mcpServersJson.value
  const raw = draft.trim() || null
  try {
    const result = await validateMcpConfiguration(raw)
    if (sequence !== mcpSaveSequence || mcpServersJson.value !== draft) return
    showMcpDiagnostics(result)
    if (!result.valid) {
      ui.toast('MCP 配置未保存，请修正下列诊断', 'error')
      return
    }
    await settings.set('agentMcpServers', raw)
    if (sequence === mcpSaveSequence) {
      ui.toast(raw ? 'MCP 配置已保存' : 'MCP 配置已清空', 'success')
    }
  } catch (e) {
    if (sequence === mcpSaveSequence && mcpServersJson.value === draft) {
      mcpValidationError.value = 'MCP 配置校验或保存失败：' + String((e && e.message) || e)
    }
    ui.toast('MCP 配置未保存：' + String((e && e.message) || e), 'error')
  }
}

// ---------- 内置浏览器 ----------
async function toggleBrowserEnabled(value) {
  try {
    await window.api.browser.setEnabled(value)
    settings.settings.browserEnabled = value
    browserEnabled.value = value
    ui.toast(value ? '内置浏览器已启用' : '内置浏览器已停用，所有标签已关闭', 'success')
  } catch (error) {
    browserEnabled.value = !value
    ui.toast('浏览器开关保存失败：' + String(error.message || error), 'error')
  }
}
async function toggleBrowserPrivateNetwork(value) {
  browserAllowPrivateNetwork.value = value
  await settings.set('browserAllowPrivateNetwork', value)
  ui.toast(value ? '已允许访问内网地址，请仅用于可信网络' : '已恢复仅访问公网地址', 'warn')
}
async function clearBrowserData() {
  const ok = await ui.confirm({
    title: '清除浏览器数据',
    message: '将关闭所有标签并清除 Cookie、本地存储和缓存。',
    impact: '用户浏览器登录态会丢失，此操作不可撤销。',
    confirmText: '清除数据'
  })
  if (!ok) return
  try {
    await window.api.browser.clearData()
    ui.toast('浏览器数据已清除', 'success')
  } catch (error) {
    ui.toast('清除失败：' + String(error.message || error), 'error')
  }
}

async function toggleComputerEnabled() {
  const value = !computerEnabled.value
  computerEnabled.value = value
  try {
    await settings.set('computerUseEnabled', value)
    if (!value && window.api.computer) await window.api.computer.stop()
    ui.toast(value ? '电脑操作已启用（默认仍需逐次确认）' : '电脑操作已停用', 'success')
  } catch (error) {
    computerEnabled.value = !value
    ui.toast('电脑操作开关保存失败：' + String(error.message || error), 'error')
  }
}

// ---------- 命令沙箱（阶段 1）：启用 = UAC 提权安装并打开开关；停用仅切开关，不卸载 ----------
async function refreshSandboxStatus() {
  if (!window.api.sandbox) {
    sandboxInstalled.value = false
    sandboxHint.value = ''
    return
  }
  try {
    const s = await window.api.sandbox.status()
    sandboxInstalled.value = !!s.installed
    sandboxNetFirewallReady.value = s.netFirewallReady === true
    // 未显式保存过白名单时，把主进程的默认清单填进输入框，用户看得见、改得动。
    if (
      !sandboxNetAllowlist.value &&
      settings.settings.agentSandboxNetAllowlist == null &&
      Array.isArray(s.defaultNetAllowlist)
    ) {
      sandboxNetAllowlist.value = s.defaultNetAllowlist.join('\n')
    }
    sandboxHint.value = s.installed
      ? `已安装（沙箱账号 ${s.account}，联网默认阻断）`
      : s.lastError
        ? `未安装：上次安装失败——${s.lastError}`
        : '未安装：点击启用并在系统弹窗中确认管理员授权后，自动创建沙箱账号与防火墙规则'
  } catch {
    sandboxInstalled.value = false
    sandboxHint.value = ''
  }
}

async function toggleSandboxNet() {
  if (!sandboxEnabled.value) return
  const value = !sandboxNetEnabled.value
  try {
    await window.api.settings.set('agentCommandSandboxNet', value ? 'on' : 'off')
    sandboxNetEnabled.value = value
    ui.toast(
      value ? '沙箱内联网已启用：联网命令只经本机白名单代理出站' : '沙箱内联网已停用',
      'success'
    )
  } catch (error) {
    ui.toast('沙箱内联网设置失败：' + String((error && error.message) || error), 'error')
  }
}

async function saveSandboxNetAllowlist() {
  const value = String(sandboxNetAllowlist.value || '').trim()
  try {
    await window.api.settings.set('agentSandboxNetAllowlist', value)
    ui.toast(
      value ? '联网域名白名单已保存' : '联网域名白名单已清空：联网命令将全部被拒绝',
      'success'
    )
  } catch (error) {
    ui.toast('联网域名白名单保存失败：' + String((error && error.message) || error), 'error')
  }
}

async function toggleAutoReview() {
  if (!sandboxEnabled.value) return
  const value = !autoReviewEnabled.value
  try {
    await settings.set('agentCommandAutoReview', value ? 'on' : 'off')
    autoReviewEnabled.value = value
    ui.toast(
      value ? '命令预审已启用：仅策略无法判定的命令会先送模型复核' : '命令预审已停用',
      'success'
    )
  } catch (error) {
    ui.toast('命令预审设置失败：' + String((error && error.message) || error), 'error')
  }
}

async function toggleSandbox() {
  if (sandboxBusy.value) return
  const value = !sandboxEnabled.value
  if (value) {
    sandboxBusy.value = true
    try {
      const r = await window.api.sandbox.enable()
      if (!r || !r.ok) {
        sandboxEnabled.value = false
        ui.toast('命令沙箱启用失败：' + String((r && r.error) || '未知错误'), 'error')
      } else {
        sandboxEnabled.value = true
        ui.toast('命令沙箱已启用：命令在低权限账号下执行，联网与目录外写入被系统阻断', 'success')
      }
    } catch (error) {
      sandboxEnabled.value = false
      ui.toast('命令沙箱启用失败：' + String((error && error.message) || error), 'error')
    } finally {
      sandboxBusy.value = false
      refreshSandboxStatus()
    }
  } else {
    sandboxEnabled.value = false
    try {
      await window.api.sandbox.disable()
      ui.toast('命令沙箱已停用（账号与防火墙规则保留，重新启用无需再次安装）', 'success')
    } catch (error) {
      sandboxEnabled.value = true
      ui.toast('命令沙箱停用失败：' + String((error && error.message) || error), 'error')
    }
  }
}

// ---------- 会话（全局采样参数） ----------
// 这里的「会话」是全局默认：对所有会话生效，不再按单个会话单独设置。
// 落库键 chatSampling；历史消息预算属于 Agent 策略，优先级见 gateway.effectiveParams。
const SAMPLING_FIELDS = [
  { key: 'temperature', label: '随机性', api: 'temperature', help: '越低越稳定、越高越发散' },
  { key: 'topP', label: '核采样', api: 'top_p', help: '控制候选词范围' },
  { key: 'keepTurns', label: '保留轮数', api: 'keepTurns', help: '最近 N 轮对话进入上下文' },
  {
    key: 'maxChars',
    label: '历史消息预算',
    api: 'maxChars',
    help: '普通对话进入请求的字符上限；留空按模型窗口'
  }
]
const PRESETS = {
  temperature: [
    { label: '严谨', value: 0.2, hint: '事实问答、代码生成' },
    { label: '均衡', value: 0.7, hint: '日常对话' },
    { label: '发散', value: 1.1, hint: '创意写作' }
  ],
  topP: [
    { label: '收敛', value: 0.5, hint: '收窄候选词范围' },
    { label: '均衡', value: 0.9, hint: '推荐默认' },
    { label: '开放', value: 1, hint: '不截断候选词' }
  ],
  keepTurns: [
    { label: '精简', value: 6, hint: '短会话，省 token' },
    { label: '标准', value: 20, hint: '推荐默认' },
    { label: '长程', value: 50, hint: '多轮长对话' }
  ],
  maxChars: [
    { label: '聊天', value: 20000, hint: '普通聊天 Agent' },
    { label: '开发', value: 120000, hint: '代码开发 Agent' },
    { label: '分析', value: 200000, hint: '大型项目分析 Agent' }
  ]
}
// 本地草稿跟随 store 初始化后再取值，避免用默认值覆盖已存配置（F09）
const sampling = ref({})
function syncSampling() {
  const v = settings.settings.chatSampling
  sampling.value = v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : {}
}
onMounted(() => {
  if (settings.initialized) syncSampling()
})
watch(
  () => [settings.initialized, settings.settings.chatSampling],
  () => {
    if (settings.initialized) syncSampling()
  }
)
function samplingValue(key) {
  const v = sampling.value[key]
  return v === undefined || v === null ? '' : v
}
function isPreset(key, value) {
  const v = sampling.value[key]
  return v !== undefined && v !== null && Number(v) === value
}
// 数值与档位写同一字段；空值表示「不设置」，回退到该模型参数或服务端默认
async function setSampling(key, value) {
  const next = { ...sampling.value }
  if (value === '' || value === null || value === undefined) delete next[key]
  else next[key] = Number(value)
  sampling.value = next
  await settings.set('chatSampling', next)
}
function onSamplingInput(key, e) {
  const raw = e.target.value
  setSampling(key, raw === '' ? null : raw)
}
async function resetSampling() {
  sampling.value = {}
  await settings.set('chatSampling', {})
  ui.toast('已恢复为默认采样参数', 'success')
}

// ---------- 外观 ----------
const themeOptions = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' }
]
async function toggleBall(v) {
  settings.showBall = v
  await settings.set('showBall', v)
  ui.toast(v ? '已开启悬浮球（重启后生效）' : '已关闭悬浮球（重启后生效）')
}
async function toggleCloseToTray(v) {
  const prev = settings.closeToTray
  // 乐观更新：checkbox 的视觉状态跟随后端保存结果，失败时回滚。
  settings.closeToTray = v
  try {
    await settings.set('closeToTray', v)
    ui.toast(v ? '关闭窗口时将隐藏到托盘' : '关闭窗口时将退出软件')
  } catch (e) {
    settings.closeToTray = prev
    ui.toast('关闭行为保存失败：' + String((e && e.message) || e), 'error')
  }
}

// ---------- 数据 ----------
async function exportData() {
  try {
    const r = await window.api.data.export({ includeKeys: includeKeys.value })
    if (r) ui.toast(`已导出 ${r.conversations} 会话 / ${r.messages} 消息`, 'success')
  } catch (e) {
    ui.toast('导出失败：' + String((e && e.message) || e), 'error')
  }
}
async function importData() {
  try {
    const r = await window.api.data.import()
    if (r) ui.toast('导入完成', 'success')
  } catch (e) {
    ui.toast('导入失败：' + String((e && e.message) || e), 'error')
  }
}

// ---------- 运行日志 ----------
// 日志由主进程写入 userData/logs/runtime.log，这里只读最近 500 条；
// 打开分组时拉取一次，自动刷新开启时每 2 秒轮询（只在当前分组运行）。
const LOG_LIMIT = 500
const logRows = ref([])
const logLevel = ref('all')
const logQuery = ref('')
const logAutoRefresh = ref(true)
const logLoading = ref(false)
const logError = ref('')
const logStats = ref({ size: 0, bytes: 0, path: '', dir: '' })
const logExpanded = ref({})
let logTimer = null

// persistence 由主进程提供脱敏健康元数据；healthy/disabled 不展示打扰性横幅。
const logRecoveryNotice = ref(null)
watch(
  () => logStats.value && logStats.value.persistence,
  (p, previous) => {
    const recoveredAt = p && p.status === 'healthy' ? p.recoveredAt : null
    if (recoveredAt && recoveredAt !== (previous && previous.recoveredAt)) {
      logRecoveryNotice.value = recoveredAt
    } else if (!p || p.status !== 'healthy' || recoveredAt === (previous && previous.recoveredAt)) {
      logRecoveryNotice.value = null
    }
  }
)
const logPersistence = computed(() => {
  const p = logStats.value && logStats.value.persistence
  if (!p) return null
  const recovered = p.status === 'recovered' || !!logRecoveryNotice.value
  if (!recovered && !['degraded', 'error'].includes(p.status)) return null
  const error = p.lastError
    ? [
        p.lastError.reason,
        p.lastError.code ? `（${p.lastError.code}）` : '',
        p.lastError.operation ? `操作：${p.lastError.operation}` : '',
        p.lastError.at ? formatLogTime(p.lastError.at) : ''
      ]
        .filter(Boolean)
        .join(' ')
    : ''
  return {
    status: recovered ? 'recovered' : p.status,
    title: recovered
      ? '日志持久化已恢复'
      : p.status === 'error'
        ? '日志持久化错误'
        : '日志持久化降级',
    message: recovered
      ? '历史日志文件已恢复写入，内存日志仍可正常查看。'
      : '日志仍保留在内存中，但历史文件写入异常，请检查日志目录权限或磁盘空间。',
    recentError: error ? `最近错误：${error}` : ''
  }
})

const logLevelOptions = [
  { value: 'all', label: '全部' },
  { value: 'debug', label: '调试' },
  { value: 'info', label: '信息' },
  { value: 'warn', label: '警告' },
  { value: 'error', label: '错误' }
]
const logLevelText = { debug: '调试', info: '信息', warn: '警告', error: '错误' }
const logLevelClass = {
  debug: 'bg-subtle text-ink-muted',
  info: 'bg-hint text-hint-ink',
  warn: 'bg-warn text-warn-ink',
  error: 'bg-bad text-bad-ink'
}
// 事件中枢的内部事件名保留英文便于排查，同时给出中文语义。
const eventLabels = {
  'run.start': '任务开始',
  'run.end': '任务结束',
  'run.empty_result': '任务无输出',
  'run.abort_requested': '请求中止任务',
  'tool.before': '工具调用前',
  'tool.after': '工具调用后',
  'session.created': '子会话创建',
  'session.send': '发送到会话',
  'session.sent': '会话已发送',
  'hook.fired': '钩子触发',
  'mandate.denied': '授权拒绝',
  stale_event_ignored: '忽略过期事件',
  'chat:event': '对话事件',
  'agent:event': '任务事件',
  'keys:event': 'Key 事件',
  'models:progress': '模型下载',
  'kb:progress': '知识库进度',
  'app:notice': '应用通知',
  'updater:changed': '更新状态',
  'auto-update:changed': '安装包更新',
  'remote:changed': '远程控制'
}
function logDisplayMessage(e) {
  if (e.scope !== 'event') return e.message
  const label = eventLabels[e.message]
  return label ? `${label}（${e.message}）` : e.message
}

const filteredLogs = computed(() => {
  const q = logQuery.value.trim().toLowerCase()
  return logRows.value.filter((e) => {
    if (logLevel.value !== 'all' && e.level !== logLevel.value) return false
    if (!q) return true
    return `${e.level} ${e.scope || ''} ${e.message || ''} ${e.data || ''}`
      .toLowerCase()
      .includes(q)
  })
})

async function loadLogs() {
  if (!window.api.logs || logLoading.value) return
  logLoading.value = true
  try {
    const [rows, stats] = await Promise.all([
      window.api.logs.list({ limit: LOG_LIMIT }),
      window.api.logs.stats()
    ])
    logRows.value = Array.isArray(rows) ? rows : []
    logStats.value = stats || {}
    logError.value = ''
  } catch (e) {
    logError.value = String((e && e.message) || e)
  } finally {
    logLoading.value = false
  }
}

function syncLogTimer() {
  if (section.value === 'logs' && logAutoRefresh.value) {
    if (!logTimer) logTimer = setInterval(loadLogs, 2000)
  } else if (logTimer) {
    clearInterval(logTimer)
    logTimer = null
  }
}

watch(section, (v) => {
  if (v === 'logs') loadLogs()
  syncLogTimer()
})
watch(logAutoRefresh, syncLogTimer)
onMounted(() => {
  if (section.value === 'logs') {
    loadLogs()
    syncLogTimer()
  }
})
onBeforeUnmount(() => {
  if (logTimer) clearInterval(logTimer)
  logTimer = null
})

function formatLogTime(at) {
  const d = new Date(Number(at) || 0)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n, len = 2) => String(n).padStart(len, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

function formatLogBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
}

function prettyLogData(raw) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return String(raw || '')
  }
}

async function copyLogs() {
  if (!filteredLogs.value.length) return
  const text = filteredLogs.value
    .map((e) =>
      [formatLogTime(e.at), e.level, e.scope || '', e.message || '', e.data || '']
        .filter(Boolean)
        .join('  ')
    )
    .join('\n')
  try {
    await navigator.clipboard.writeText(text)
    ui.toast('已复制当前日志', 'success')
  } catch {
    ui.toast('复制失败', 'error')
  }
}

async function clearLogs() {
  if (!window.api.logs) return
  const ok = await ui.confirm({
    title: '清空运行日志',
    message: '将删除当前运行日志的全部记录。',
    impact: '清空后不可恢复；不影响会话、知识库和任务数据。',
    confirmText: '清空'
  })
  if (!ok) return
  try {
    const cleared = await window.api.logs.clear()
    if (cleared !== true) {
      // 失败时重新读取主进程，保留磁盘旧日志与真实健康状态，不能伪装成已清空。
      await loadLogs()
      ui.toast('清空失败：磁盘日志仍保留，请检查权限或磁盘空间', 'error')
      return
    }
    logExpanded.value = {}
    await loadLogs()
    ui.toast('运行日志已清空', 'success')
  } catch (e) {
    ui.toast('清空失败：' + String((e && e.message) || e), 'error')
  }
}

async function openLogFolder() {
  if (!window.api.logs) return
  try {
    const ok = await window.api.logs.openFolder()
    if (!ok) ui.toast('无法打开日志目录', 'warn')
  } catch (e) {
    ui.toast('打开失败：' + String((e && e.message) || e), 'error')
  }
}
</script>

<template>
  <div class="h-full flex min-w-0 bg-panel">
    <!-- 分组导航（F10）：任一分组一次点击可达 -->
    <nav
      class="shrink-0 bg-panel p-3 overflow-y-auto"
      :style="{ width: ui.chatListWidth + 'px' }"
      aria-label="设置分组"
    >
      <div class="px-2 pb-3 mb-1 border-b border-line-subtle">
        <div class="text-base font-semibold text-ink-primary">设置</div>
        <div class="mt-0.5 text-[11px] text-ink-muted">偏好与本地数据</div>
      </div>
      <div class="space-y-0.5">
        <button
          v-for="s in sections"
          :key="s.key"
          :data-testid="'settings-section-' + s.key"
          class="w-full h-10 rounded-lg px-3 text-left text-sm flex items-center gap-2.5 border"
          :class="
            section === s.key
              ? 'bg-surface text-ink-primary font-medium border-line-subtle shadow-sm'
              : 'border-transparent text-ink-secondary hover:bg-surface'
          "
          :aria-current="section === s.key ? 'true' : undefined"
          @click="section = s.key"
        >
          <UiIcon
            :name="s.icon"
            :size="17"
            :class="section === s.key ? 'text-brand' : 'text-ink-muted'"
          />
          <span class="truncate">{{ s.label }}</span>
        </button>
      </div>
    </nav>

    <div class="flex-1 min-w-0 m-3 chat-surface overflow-hidden flex flex-col">
      <div class="scroll-region flex-1 min-w-0 bg-surface">
        <div class="max-w-[960px] px-6 py-5 space-y-5">
          <div v-if="!settings.initialized" class="text-xs text-ink-muted" role="status">
            正在加载配置…
          </div>

          <!-- 会话：全局采样参数，对所有会话生效（不再按单个会话设置） -->
          <section v-show="section === 'chat'" class="space-y-4">
            <div>
              <h2 class="text-base font-semibold">会话</h2>
              <p class="text-xs text-ink-muted mt-1">
                以下参数对所有会话生效。留空表示不设置：采样参数回退到服务端默认，历史消息预算按模型上下文窗口。
              </p>
            </div>

            <div class="card p-4 max-w-[760px] space-y-4">
              <div
                v-for="f in SAMPLING_FIELDS"
                :key="f.key"
                :data-testid="'chat-field-' + f.key"
                class="space-y-1"
              >
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="field-label !mb-0 shrink-0 w-[68px]">{{ f.label }}</span>
                  <span class="text-xs text-ink-muted w-[72px] shrink-0">{{ f.api }}</span>
                  <input
                    type="number"
                    class="field-input !h-8 !w-20 shrink-0"
                    :data-testid="'chat-input-' + f.key"
                    :value="samplingValue(f.key)"
                    :placeholder="
                      f.key === 'keepTurns' ? '20' : f.key === 'maxChars' ? '按模型窗口' : '默认'
                    "
                    :step="f.key === 'keepTurns' || f.key === 'maxChars' ? 1 : 0.1"
                    :min="f.key === 'keepTurns' ? 1 : 0"
                    :max="
                      f.key === 'temperature'
                        ? 2
                        : f.key === 'topP'
                          ? 1
                          : f.key === 'maxChars'
                            ? 10000000
                            : 100
                    "
                    :aria-label="f.label"
                    @change="onSamplingInput(f.key, $event)"
                  />
                  <button
                    v-for="p in PRESETS[f.key]"
                    :key="p.label"
                    type="button"
                    class="btn-compact !h-8 !px-2 !text-[11px] border shrink-0"
                    :class="
                      isPreset(f.key, p.value)
                        ? 'bg-brand-soft text-brand-ink border-brand/40'
                        : 'border-line-control text-ink-secondary hover:bg-subtle'
                    "
                    :title="p.hint"
                    :data-testid="'chat-preset-' + f.key + '-' + p.value"
                    @click="setSampling(f.key, p.value)"
                  >
                    {{ p.label }}
                    <span class="text-ink-muted">{{ p.value }}</span>
                  </button>
                </div>
                <span class="field-help">{{ f.help }}</span>
              </div>

              <div class="flex items-center justify-between gap-3 border-t border-line-subtle pt-3">
                <p class="text-xs text-ink-muted">
                  最大输出长度与上下文上限属于模型自身参数，请到「模型服务 → 供应商 →
                  模型参数」中按模型配置。
                </p>
                <button
                  class="btn-secondary !h-8 shrink-0 text-xs"
                  data-testid="chat-sampling-reset"
                  @click="resetSampling"
                >
                  恢复默认
                </button>
              </div>
            </div>
          </section>

          <!-- 模型服务：列表与供应商详情由 ProviderSettings 统一承载 -->
          <section v-show="section === 'model'" class="space-y-4">
            <ProviderSettings />
          </section>

          <!-- 快捷键 -->
          <section v-show="section === 'hotkeys'" class="space-y-4">
            <h2 class="text-base font-semibold">全局快捷键</h2>
            <div class="space-y-3 max-w-md">
              <div class="flex items-center gap-3">
                <span class="text-sm flex-1">快速输入窗</span>
                <input
                  v-model="hotkeys.quick"
                  aria-label="快速输入窗快捷键"
                  class="field-input !w-40"
                  @change="saveHotkeys"
                />
              </div>
              <div class="flex items-center gap-3">
                <span class="text-sm flex-1">划词问 AI</span>
                <input
                  v-model="hotkeys.selection"
                  aria-label="划词问 AI 快捷键"
                  class="field-input !w-40"
                  @change="saveHotkeys"
                />
              </div>
              <div class="flex items-center gap-3">
                <span class="text-sm flex-1">截屏问 AI</span>
                <input
                  v-model="hotkeys.capture"
                  aria-label="截屏问 AI 快捷键"
                  class="field-input !w-40"
                  @change="saveHotkeys"
                />
              </div>
            </div>
          </section>

          <!-- 智能任务 -->
          <section v-show="section === 'agent'" class="space-y-4">
            <h2 class="text-base font-semibold">智能任务安全</h2>
            <div class="space-y-3 max-w-2xl">
              <div class="card p-4 space-y-3" data-testid="agent-directory-security">
                <div>
                  <span class="field-label">项目会话授权目录</span>
                  <p class="field-help mt-1">
                    在会话列表「项目」中添加的目录，自动成为该项目下所有会话的文件读写授权范围和命令工作目录，无需另行设置。
                  </p>
                </div>
                <div class="border-t border-line-subtle pt-3">
                  <span class="field-label">内置公共目录（独立会话）</span>
                  <p class="field-help mt-1">
                    独立会话（非项目内新建）自动落入应用内置公共目录：安装目录内
                    workspace，随应用自动创建，无需配置；与项目目录受同一套四级权限约束。
                  </p>
                </div>
              </div>
              <div
                class="max-w-2xl rounded-lg border border-warn/40 bg-warn-soft p-3 text-xs text-warn-ink"
              >
                <strong>命令特权提示：</strong>run_command 不受文件目录 guard 限制，不属于文件沙箱；
                它以当前 Windows 用户权限在工作目录执行，仍需逐次确认，可访问授权目录之外的文件。
                启用下方「命令沙箱」后，命令改在低权限沙箱账号下执行，联网与目录外写入由系统强制阻断。
              </div>
              <div
                class="max-w-2xl rounded-lg border border-line-subtle bg-panel p-3"
                data-testid="agent-command-sandbox"
              >
                <div class="flex items-center justify-between gap-3">
                  <div>
                    <span class="field-label">命令沙箱（Windows 专用账号）</span>
                    <p class="field-help mt-1">
                      默认关闭。启用时创建本地低权限账号
                      MiniAgentSandbox，并按账号添加防火墙规则阻断联网（需管理员确认一次，停用不卸载账号）；
                      启用后 run_command
                      在授权目录内以沙箱账号执行：目录外写入被拒、联网被阻断、.git
                      保持只读。沙箱不可用时按失败安全回退为逐次确认，绝不静默放行。
                    </p>
                  </div>
                  <button
                    class="btn-compact shrink-0"
                    data-testid="sandbox-toggle"
                    :aria-pressed="sandboxEnabled"
                    :disabled="sandboxBusy"
                    @click="toggleSandbox"
                  >
                    {{
                      sandboxBusy
                        ? '处理中…'
                        : sandboxEnabled
                          ? '已启用'
                          : sandboxInstalled
                            ? '启用'
                            : '启用（需管理员）'
                    }}
                  </button>
                </div>
                <p v-if="sandboxHint" class="field-help mt-2" data-testid="sandbox-hint">
                  {{ sandboxHint }}
                </p>
                <div
                  class="flex items-center justify-between gap-3 mt-3 pt-3 border-t border-subtle"
                >
                  <div>
                    <span class="field-label">沙箱内联网（域名白名单，实验）</span>
                    <p class="field-help mt-1">
                      启用后联网类命令路由到联网沙箱账号 MiniAgentSandboxNet，唯一出口是本机
                      127.0.0.1:17890
                      白名单代理：只有清单内域名可达，直连与清单外域名均被防火墙/代理阻断；
                      其余命令仍走断网账号。仅对尊重 HTTP_PROXY 的客户端生效。
                    </p>
                  </div>
                  <button
                    class="btn-compact shrink-0"
                    data-testid="sandbox-net-toggle"
                    :aria-pressed="sandboxNetEnabled"
                    :disabled="!sandboxEnabled"
                    @click="toggleSandboxNet"
                  >
                    {{ sandboxNetEnabled ? '已启用' : '启用' }}
                  </button>
                </div>
                <div
                  v-if="sandboxEnabled"
                  class="mt-3 pt-3 border-t border-subtle"
                  data-testid="sandbox-net-allowlist-box"
                >
                  <label class="block">
                    <span class="field-label">联网域名白名单（每行一个，支持 *.example.com）</span>
                    <textarea
                      v-model="sandboxNetAllowlist"
                      class="field-input mt-1 font-mono"
                      rows="5"
                      :disabled="!sandboxNetEnabled"
                      data-testid="sandbox-net-allowlist"
                      @change="saveSandboxNetAllowlist"
                    ></textarea>
                  </label>
                  <p class="field-help mt-1">
                    留空表示不允许任何域名；裸域名只匹配自身，子域请写 *.example.com。
                  </p>
                  <p
                    v-if="!sandboxNetFirewallReady"
                    class="field-help mt-1"
                    data-testid="sandbox-net-firewall-hint"
                  >
                    注意：当前防火墙仍是旧的端口级规则。请先停用再重新启用命令沙箱（需管理员）以更新规则，否则联网档不可用。
                  </p>
                </div>
                <div
                  class="flex items-center justify-between gap-3 mt-3 pt-3 border-t border-subtle"
                >
                  <div>
                    <span class="field-label">命令预审（AI 复核，实验）</span>
                    <p class="field-help mt-1">
                      仅对命令策略无法判定、已被升级为逐次确认的 run_command 送当前模型预审；
                      明确低风险才在沙箱内自动执行，其余仍弹卡。策略禁止、编码载荷、提权与破坏性黑名单不送审。
                    </p>
                  </div>
                  <button
                    class="btn-compact shrink-0"
                    data-testid="sandbox-auto-review-toggle"
                    :aria-pressed="autoReviewEnabled"
                    :disabled="!sandboxEnabled"
                    @click="toggleAutoReview"
                  >
                    {{ autoReviewEnabled ? '已启用' : '启用' }}
                  </button>
                </div>
              </div>
              <div class="max-w-md">
                <label class="block">
                  <span class="field-label">最大步数</span>
                  <input
                    v-model="maxSteps"
                    type="number"
                    min="1"
                    max="50"
                    class="field-input"
                    @change="saveAgent"
                  />
                </label>
                <label class="block mt-3">
                  <span class="field-label">上下文预算（字符）</span>
                  <input
                    v-model="contextBudget"
                    type="number"
                    min="2000"
                    max="10000000"
                    class="field-input"
                    placeholder="自动（模型窗口）"
                    data-testid="agent-context-budget"
                    @change="saveAgent"
                  />
                </label>
                <p class="field-help mt-1">
                  Agent 运行的历史消息预算；项目可在项目菜单中覆盖，单个 Run
                  也可显式指定。留空按模型上下文窗口。
                </p>
                <p class="field-help mt-1">
                  项目会话使用会话页「项目」中添加的目录；独立会话使用内置公共目录（安装目录内
                  workspace）。
                </p>
              </div>
              <div class="max-w-2xl rounded-lg border border-line-subtle bg-panel p-3">
                <div class="flex items-center justify-between gap-3">
                  <div>
                    <span class="field-label">电脑操作（Windows UIA + 浏览器 CDP）</span>
                    <p class="field-help mt-1">
                      默认关闭。启用后仍按工具风险审批；密码控件禁止写入，所有动作要求目标窗口在前台。需要
                      .NET 10 Windows Desktop Runtime。
                    </p>
                  </div>
                  <button
                    class="btn-compact shrink-0"
                    data-testid="computer-enabled-toggle"
                    :aria-pressed="computerEnabled"
                    @click="toggleComputerEnabled"
                  >
                    {{ computerEnabled ? '已启用' : '已停用' }}
                  </button>
                </div>
              </div>
              <label class="block max-w-2xl">
                <span class="field-label">MCP 服务器配置（JSON，可选）</span>
                <textarea
                  v-model="mcpServersJson"
                  rows="3"
                  data-testid="mcp-servers-json"
                  :aria-invalid="!!mcpDiagnostics.length || !!mcpValidationError"
                  placeholder='例如: {"docs": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/docs"]}}'
                  class="field-input font-mono text-xs"
                  @change="saveMcpServers"
                ></textarea>
                <span class="field-help mt-1 block">
                  留空保存为 null（不配置 MCP）；非法 JSON、command 或 args 会阻止保存。 可选
                  <code>"sandbox": true</code
                  >：服务器在联网沙箱账号下启动（需同时开启命令沙箱与沙箱内联网；仅支持 .exe
                  或无扩展名命令）。
                </span>
                <div
                  v-if="mcpDiagnostics.length"
                  data-testid="mcp-diagnostics"
                  class="mt-2 rounded-lg border border-bad/40 bg-bad-soft p-2 text-xs text-bad-ink"
                  role="alert"
                >
                  <p v-for="(d, i) in mcpDiagnostics" :key="i" :data-code="d.code">
                    {{ mcpDiagnosticText(d) }}
                  </p>
                </div>
                <span
                  v-if="mcpValidationError"
                  data-testid="mcp-validation-error"
                  class="field-help mt-1 block text-bad-ink"
                  role="alert"
                  >{{ mcpValidationError }}</span
                >
              </label>
              <label class="block max-w-2xl">
                <span class="field-label">命令策略（JSON，可选）</span>
                <textarea
                  v-model="execPolicyJson"
                  rows="5"
                  data-testid="exec-policy-json"
                  placeholder='例如: {"rules":[{"id":"allow-git-status","match":["git","status"],"decision":"allow","justification":"只读查询"}]}'
                  class="field-input font-mono text-xs"
                  @change="saveExecPolicy"
                ></textarea>
                <span class="field-help mt-1 block">
                  规则按 argv 前缀匹配；decision 取 allow / prompt / forbidden。allow
                  只在已有可执行档位内免确认，forbidden 与 destructive 仍受四档权限约束。
                  解析失败时回退正则黑名单。
                </span>
                <span
                  v-if="execPolicyError"
                  class="field-help mt-1 block text-bad-ink"
                  role="alert"
                  >{{ execPolicyError }}</span
                >
              </label>
              <div class="max-w-2xl rounded-lg border border-line-subtle bg-panel p-3">
                <div class="flex items-center justify-between gap-3">
                  <span class="field-label">已批准作用域</span>
                  <button class="btn-secondary !h-7 !px-2 text-xs" @click="loadApprovalScopes">
                    刷新
                  </button>
                </div>
                <p v-if="!approvalScopes.length" class="field-help mt-1">暂无已批准作用域。</p>
                <ul v-else class="mt-2 space-y-2 text-xs">
                  <li
                    v-for="s in approvalScopes"
                    :key="s.approval_id"
                    class="flex items-center justify-between gap-3 rounded border border-line-subtle px-2 py-1.5"
                  >
                    <span class="min-w-0">
                      <code class="font-code text-brand-ink">{{ s.tool }}</code>
                      <span class="text-ink-muted">
                        · {{ approvalScopeLabel[s.scope] || s.scope }} · 到期
                        {{ formatScopeExpiry(s.expires_at) }}
                      </span>
                    </span>
                    <button
                      class="btn-secondary !h-7 !px-2 text-xs"
                      :disabled="approvalScopeBusy === s.approval_id"
                      @click="revokeApprovalScope(s.approval_id)"
                    >
                      撤销
                    </button>
                  </li>
                </ul>
                <span v-if="approvalScopeError" class="field-help mt-1 block text-bad-ink">{{
                  approvalScopeError
                }}</span>
              </div>
              <label class="block max-w-2xl">
                <span class="field-label">生命周期钩子（JSON 数组，可选）</span>
                <textarea
                  v-model="hooksJson"
                  rows="6"
                  data-testid="hooks-json"
                  :placeholder="`例如: [{&quot;stage&quot;:&quot;run.end&quot;,&quot;action&quot;:&quot;notify&quot;,&quot;message&quot;:&quot;任务完成&quot;},{&quot;stage&quot;:&quot;tool.before&quot;,&quot;action&quot;:&quot;block&quot;,&quot;match&quot;:{&quot;tool&quot;:&quot;run_command&quot;},&quot;reason&quot;:&quot;本机禁止执行命令&quot;}]`"
                  class="field-input font-mono text-xs"
                  @change="saveHooks"
                ></textarea>
                <span class="field-help mt-1 block">
                  可用阶段：{{ hookStages.join(' / ') }}；可用动作：{{ hookActions.join(' / ') }}。
                  block 仅能让操作更严格（无法放行需要确认的调用），notify 会在界面弹一条提示。
                </span>
                <span v-if="hooksError" class="field-help mt-1 block text-bad-ink">{{
                  hooksError
                }}</span>
              </label>
            </div>
          </section>

          <!-- 内置浏览器 -->
          <section v-show="section === 'browser'" class="space-y-4">
            <h2 class="text-base font-semibold">内置浏览器</h2>
            <div class="space-y-3 max-w-2xl">
              <label class="flex items-center gap-2 cursor-pointer min-h-[36px]">
                <input
                  type="checkbox"
                  data-testid="browser-enabled"
                  :checked="browserEnabled"
                  @change="toggleBrowserEnabled($event.target.checked)"
                />
                <span>启用内置浏览器</span>
              </label>
              <p class="field-help -mt-2">
                用户标签保存登录态；Agent 标签按任务隔离，任务结束自动关闭，不读取用户 Cookie。
              </p>
              <label class="flex items-center gap-2 cursor-pointer min-h-[36px]">
                <input
                  type="checkbox"
                  data-testid="browser-private-network"
                  :checked="browserAllowPrivateNetwork"
                  @change="toggleBrowserPrivateNetwork($event.target.checked)"
                />
                <span>允许访问内网和本地地址</span>
              </label>
              <p class="field-help -mt-2">
                默认阻止回环、私网和链路本地地址。仅在需要访问可信内网服务时开启。
              </p>
              <div>
                <button
                  class="btn-secondary"
                  data-testid="browser-clear-data"
                  @click="clearBrowserData"
                >
                  清除浏览器数据
                </button>
              </div>
            </div>
          </section>

          <!-- 本地嵌入模型 -->
          <section v-show="section === 'models'" class="space-y-4">
            <h2 class="text-base font-semibold">本地向量模型</h2>
            <p class="text-xs text-ink-muted">
              知识库可用本地 ONNX 模型（onnxruntime + faiss）生成向量，全程离线、文档不出本机。
              量化版（int8）体积小速度快，非量化版（fp32）精度略高；下载后在「知识库 →
              新建」中选择。
            </p>
            <div class="card overflow-hidden">
              <table class="w-full text-sm">
                <thead class="bg-subtle text-ink-secondary">
                  <tr>
                    <th class="text-left px-3 py-2 font-medium">模型</th>
                    <th class="text-left px-3 py-2 font-medium w-28">精度</th>
                    <th class="text-left px-3 py-2 font-medium w-16">维度</th>
                    <th class="text-left px-3 py-2 font-medium w-24">大小</th>
                    <th class="text-left px-3 py-2 font-medium w-28">状态</th>
                    <th class="w-24"></th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="p in settings.modelPackages"
                    :key="p.id"
                    class="border-t border-line-subtle"
                    :data-testid="'model-' + p.model + '-' + p.quant"
                  >
                    <td class="px-3 py-2.5 font-medium">{{ p.model }}</td>
                    <td class="px-3 py-2.5">
                      {{ p.quant === 'int8' ? '量化 int8' : '非量化 fp32' }}
                    </td>
                    <td class="px-3 py-2.5">{{ p.dim }}</td>
                    <td class="px-3 py-2.5 text-ink-muted">
                      {{ p.downloaded ? fmtSize(p.sizeBytes) : p.sizeHint }}
                    </td>
                    <td class="px-3 py-2.5">
                      <span v-if="p.downloaded" class="text-ok-ink text-xs">已下载</span>
                      <span
                        v-else-if="pkgProgress(p)"
                        class="text-ink-secondary text-xs"
                        role="status"
                        >{{ pkgProgress(p) }}</span
                      >
                      <span v-else class="text-ink-muted text-xs">未下载</span>
                    </td>
                    <td class="px-3 py-2.5 text-right whitespace-nowrap">
                      <button
                        v-if="!p.downloaded"
                        class="btn-compact btn-secondary !h-7 !px-2 text-xs"
                        data-testid="model-download"
                        :disabled="!!pkgProgress(p)"
                        @click="downloadPkg(p)"
                      >
                        下载
                      </button>
                      <button
                        v-else
                        class="btn-compact !h-7 !px-2 text-xs hover:!text-red-500"
                        :aria-label="'删除模型 ' + p.model"
                        @click="removePkg(p)"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="card p-4 space-y-2">
              <span class="field-label">向量模型 CPU 占用档位</span>
              <select
                v-model="kbEmbedCpuLevel"
                data-testid="kb-embed-cpu-level"
                class="field-input max-w-xs"
                @change="saveEmbedCpuLevel"
              >
                <option value="low">低（默认 · 1 线程，最小占用）</option>
                <option value="mid">中（4 线程）</option>
                <option value="high">高（不限制，使用全部核心）</option>
              </select>
              <p class="field-help mt-1">
                控制知识库向量模型（onnxruntime）推理线程数，避免索引/检索时占满 CPU
                导致窗口卡顿；默认最低档。调整后下一次嵌入批次生效。
              </p>
            </div>
            <div class="text-xs text-ink-muted">
              模型来源：HuggingFace 镜像（hf-mirror.com），存放于数据目录 models/ 下。
            </div>
          </section>

          <!-- 外观 -->
          <section v-show="section === 'appearance'" class="space-y-4">
            <h2 class="text-base font-semibold">外观</h2>
            <div class="flex items-center gap-2 text-sm">
              <label class="flex items-center gap-2 cursor-pointer min-h-[36px]">
                <input
                  type="checkbox"
                  data-testid="close-to-tray"
                  :checked="settings.closeToTray"
                  @change="toggleCloseToTray($event.target.checked)"
                />
                <span>关闭窗口时隐藏到托盘</span>
              </label>
            </div>
            <p class="text-xs text-ink-muted -mt-2">
              关闭此选项后，点击关闭按钮会退出软件；托盘菜单的「退出」始终真正退出。
            </p>
            <div class="flex items-center gap-6 text-sm flex-wrap">
              <div class="flex items-center gap-4">
                <span class="text-ink-secondary">主题</span>
                <label
                  v-for="t in themeOptions"
                  :key="t.value"
                  class="flex items-center gap-1.5 cursor-pointer min-h-[36px]"
                >
                  <input
                    type="radio"
                    name="theme"
                    :value="t.value"
                    :checked="ui.theme === t.value"
                    @change="ui.setTheme(t.value)"
                  />
                  <span>{{ t.label }}</span>
                </label>
              </div>
              <label class="flex items-center gap-2 cursor-pointer min-h-[36px]">
                <input
                  type="checkbox"
                  :checked="settings.autostart"
                  @change="settings.setAutostart($event.target.checked)"
                />
                <span>开机自启</span>
              </label>
              <label class="flex items-center gap-2 cursor-pointer min-h-[36px]">
                <input
                  type="checkbox"
                  :checked="settings.showBall"
                  @change="toggleBall($event.target.checked)"
                />
                <span>悬浮球</span>
              </label>
            </div>
          </section>

          <!-- 数据 -->
          <section v-show="section === 'data'" class="space-y-4">
            <h2 class="text-base font-semibold">数据</h2>
            <div class="flex items-center gap-3 text-sm flex-wrap">
              <button class="btn-secondary" @click="exportData">导出备份</button>
              <label class="flex items-center gap-1.5 cursor-pointer">
                <input v-model="includeKeys" type="checkbox" />
                <span class="text-ink-secondary"
                  >包含 API Key（<span class="text-warn-ink">导出文件含明文 Key，请谨慎保管</span
                  >）</span
                >
              </label>
              <button class="btn-secondary" @click="importData">导入备份</button>
            </div>
            <div v-if="settings.info" class="text-xs text-ink-muted">
              Mini Agent v{{ settings.info.version
              }}<span v-if="settings.info.commit">
                · 构建 {{ settings.info.commit.slice(0, 7) }}</span
              >
              · {{ settings.info.driver }} · 数据目录 {{ settings.info.dataDir }}
            </div>
            <div class="flex items-center gap-2 text-xs flex-wrap" data-testid="settings-update">
              <button
                class="btn-secondary !h-8 text-xs"
                :disabled="autoUpdate.busy || autoUpdate.downloading"
                @click="autoUpdate.check(true)"
              >
                <UiIcon name="refresh" :size="14" />
                {{ autoUpdate.busy ? '检查中…' : '检查更新' }}
              </button>
              <span v-if="!autoUpdate.enabled" class="text-ink-muted">
                开发环境未启用安装包更新
              </span>
              <span v-else-if="autoUpdate.downloaded" class="text-brand-ink">
                v{{ autoUpdate.version }} 已下载，重启后安装
              </span>
              <span v-else-if="autoUpdate.downloading" class="text-brand-ink">
                正在下载 v{{ autoUpdate.version }}（{{ autoUpdate.percent }}%）
              </span>
              <span v-else-if="autoUpdate.available" class="text-brand-ink">
                发现新版本 v{{ autoUpdate.version }}
              </span>
              <span v-else-if="autoUpdate.phase === 'up-to-date'" class="text-ink-muted">
                已是最新版本
              </span>
              <span v-else-if="autoUpdate.error" class="text-warn-ink break-words">
                {{ autoUpdate.error }}
              </span>
            </div>
          </section>

          <!-- 运行日志：主进程控制台 + 事件中枢 + 显式业务日志 -->
          <section v-show="section === 'logs'" class="space-y-4">
            <div class="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <h2 class="text-base font-semibold">运行日志</h2>
                <p class="text-xs text-ink-muted mt-1">
                  记录应用启动、任务与工具调用、后台事件和主进程告警。界面展示最近
                  {{ LOG_LIMIT }} 条，完整日志按 JSONL 写入本地文件，敏感字段会脱敏。
                </p>
              </div>
              <div class="flex items-center gap-2 flex-wrap">
                <button
                  class="btn-secondary !h-8 text-xs"
                  data-testid="log-refresh"
                  :disabled="logLoading"
                  @click="loadLogs"
                >
                  刷新
                </button>
                <button
                  class="btn-secondary !h-8 text-xs"
                  data-testid="log-open-folder"
                  @click="openLogFolder"
                >
                  打开日志目录
                </button>
                <button
                  class="btn-secondary !h-8 text-xs"
                  data-testid="log-copy"
                  :disabled="!filteredLogs.length"
                  @click="copyLogs"
                >
                  复制当前列表
                </button>
                <button
                  class="btn-secondary !h-8 text-xs hover:!text-red-500"
                  data-testid="log-clear"
                  @click="clearLogs"
                >
                  清空
                </button>
              </div>
            </div>

            <div
              v-if="logPersistence"
              data-testid="log-persistence-health"
              :data-status="logPersistence.status"
              class="rounded-lg border p-3 text-xs"
              :class="
                logPersistence.status === 'recovered'
                  ? 'border-hint/40 bg-hint text-hint-ink'
                  : 'border-warn/40 bg-warn-soft text-warn-ink'
              "
              role="status"
            >
              <p class="font-medium">{{ logPersistence.title }}</p>
              <p class="mt-1">{{ logPersistence.message }}</p>
              <p v-if="logPersistence.recentError" class="mt-1" data-testid="log-persistence-error">
                {{ logPersistence.recentError }}
              </p>
            </div>

            <div class="card overflow-hidden">
              <div
                class="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line-subtle bg-subtle"
              >
                <label class="flex items-center gap-1.5 text-xs text-ink-secondary">
                  <input v-model="logAutoRefresh" type="checkbox" data-testid="log-auto-refresh" />
                  自动刷新
                </label>
                <select
                  v-model="logLevel"
                  class="field-input !h-8 !w-24 text-xs"
                  data-testid="log-level"
                  aria-label="日志级别"
                >
                  <option v-for="o in logLevelOptions" :key="o.value" :value="o.value">
                    {{ o.label }}
                  </option>
                </select>
                <input
                  v-model="logQuery"
                  class="field-input !h-8 !w-64 text-xs"
                  data-testid="log-search"
                  placeholder="搜索级别 / 范围 / 内容"
                  aria-label="搜索日志"
                />
                <span class="text-xs text-ink-muted ml-auto whitespace-nowrap">
                  显示 {{ filteredLogs.length }} / {{ logRows.length }} 条 · 文件
                  {{ formatLogBytes(logStats.bytes) }}
                </span>
              </div>

              <div class="max-h-[560px] overflow-y-auto">
                <div
                  v-if="logLoading && !logRows.length"
                  class="px-4 py-10 text-center text-xs text-ink-muted"
                  role="status"
                >
                  正在加载运行日志…
                </div>
                <div
                  v-else-if="!filteredLogs.length"
                  class="px-4 py-10 text-center text-xs text-ink-muted"
                >
                  {{ logRows.length ? '没有匹配的日志' : '暂无运行日志' }}
                </div>
                <template v-else>
                  <div
                    v-for="e in filteredLogs"
                    :key="e.id"
                    class="px-3 py-2 border-b border-line-subtle last:border-b-0 font-code text-xs"
                    data-testid="log-row"
                  >
                    <div class="flex items-start gap-2">
                      <span
                        class="shrink-0 text-ink-muted w-[148px]"
                        :title="new Date(e.at).toLocaleString('zh-CN')"
                        >{{ formatLogTime(e.at) }}</span
                      >
                      <span
                        class="badge shrink-0"
                        :class="logLevelClass[e.level] || logLevelClass.info"
                        >{{ logLevelText[e.level] || e.level }}</span
                      >
                      <span class="shrink-0 text-ink-muted">{{ e.scope }}</span>
                      <span
                        class="min-w-0 flex-1 whitespace-pre-wrap break-words"
                        :class="
                          e.level === 'error'
                            ? 'text-bad-ink'
                            : e.level === 'warn'
                              ? 'text-warn-ink'
                              : 'text-ink-primary'
                        "
                        >{{ logDisplayMessage(e) }}</span
                      >
                      <button
                        v-if="e.data"
                        type="button"
                        class="shrink-0 text-link hover:underline"
                        @click="logExpanded[e.id] = !logExpanded[e.id]"
                      >
                        {{ logExpanded[e.id] ? '收起' : '详情' }}
                      </button>
                    </div>
                    <pre
                      v-if="e.data && logExpanded[e.id]"
                      class="mt-1.5 p-2 rounded-lg bg-subtle overflow-x-auto max-h-64 whitespace-pre-wrap break-words"
                      >{{ prettyLogData(e.data) }}</pre>
                  </div>
                </template>
              </div>
            </div>

            <div class="flex items-center gap-2 text-xs text-ink-muted flex-wrap">
              <span class="break-all">日志文件：{{ logStats.path || '（未初始化）' }}</span>
              <span v-if="logError" class="text-bad-ink">{{ logError }}</span>
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>
</template>
