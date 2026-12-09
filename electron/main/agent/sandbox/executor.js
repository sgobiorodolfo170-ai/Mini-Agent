// 命令沙箱 · 阶段 1：执行器（docs/项目沙箱机制引入方案-2026-11-28.md §3.1/§3.5）。
// run_command 在「命令沙箱」启用时改走本执行器：helper（sandbox-helper.exe）以
// CreateProcessWithLogonW 在沙箱账号下启动 powershell.exe；输出经交换目录文件回传。
//
// fail closed（引入方案 §3.5）：沙箱不可用（未安装/组件缺失/目录授权失败/helper
// 崩溃）一律返回失败、绝不回退到以当前用户权限直接执行；决定层的权限升级
// （agent/index.js decide）另把这种状态下的 run_command 升到 destructive 档，
// 完全访问也不会静默自动放行。
const fs = require('fs')
const path = require('path')
const cp = require('child_process')
const { sanitizeChildEnv } = require('./env')
const { proxyEnv } = require('./proxy-env')
const { processRegistry } = require('../../lifecycle')
const {
  SANDBOX_ACCOUNT,
  NET_ACCOUNT,
  NET_PROXY_PORT,
  SWAP_DIR,
  sandboxDir,
  helperPath,
  passwordFile,
  netPasswordFile,
  ensuredDirsFile,
  setupResultFile,
  isReady
} = require('./paths')

// 已授权目录缓存（内存 + userData/sandbox/ensured-dirs.json 持久化）。
// 值为目录创建时间（birthtimeMs）：目录被删重建后创建时间变化，缓存视为过期，
// 重新执行 icacls —— 否则重建后的新目录拿不到 grant/deny，.git 写保护会静默缺失
// （非系统盘上 Authenticated Users 继承 Modify，写入会继续走继承权限）。
let ensuredDirs = null

function loadEnsuredDirs() {
  try {
    const raw = JSON.parse(fs.readFileSync(ensuredDirsFile(), 'utf8'))
    const map = new Map()
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) map.set(String(k).toLowerCase(), Number(v))
    }
    return map
  } catch {
    return new Map()
  }
}

function persistEnsuredDirs() {
  try {
    fs.mkdirSync(sandboxDir(), { recursive: true })
    fs.writeFileSync(ensuredDirsFile(), JSON.stringify(Object.fromEntries(ensuredDirs)), 'utf8')
  } catch {
    // 持久化失败只影响下次启动重复做一次 icacls，不影响正确性
  }
}

function runCapture(exe, args) {
  try {
    const r = cp.spawnSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: 30000 })
    return r.status === 0
  } catch {
    return false
  }
}

// 为授权目录配置沙箱账号 ACL：目录属主是应用用户（持 WRITE_DAC），无需提权。
// .git 显式 deny 写/删（覆盖从目录根继承的 Modify），保持递归只读（引入方案 §3.4）。
// 注意 deny 必须用具体权限位而非泛型 (W,D)：泛型 W 隐含 SYNCHRONIZE 位，而同步打开
// 文件必请求该位，deny ACE 命中请求掩码任一位即整体拒绝 → 连读都会被挡（真机验证发现）。
const DENY_DIR = '(OI)(CI)(WD,AD,WEA,WA,DC,DE)'
const DENY_FILE = '(WD,AD,WEA,WA,DE)'
// 阶段 3：离线与联网账号同时授权/deny（联网账号 best-effort——未装联网档时账号不存在，
// 授权失败可容忍，不影响离线账号的主边界）。
function ensureDirAcl(dir) {
  if (!dir || !fs.existsSync(dir)) return false
  if (ensuredDirs === null) ensuredDirs = loadEnsuredDirs()
  const key = String(dir).toLowerCase()
  let birth = 0
  try {
    birth = fs.statSync(dir).birthtimeMs
  } catch {
    return false
  }
  if (ensuredDirs.get(key) === birth) return true
  if (!runCapture('icacls.exe', [dir, '/grant', `${SANDBOX_ACCOUNT}:(OI)(CI)M`])) return false
  runCapture('icacls.exe', [dir, '/grant', `${NET_ACCOUNT}:(OI)(CI)M`])
  const gitPath = path.join(dir, '.git')
  if (fs.existsSync(gitPath)) {
    const isDir = fs.statSync(gitPath).isDirectory()
    const denyOff = isDir ? DENY_DIR : DENY_FILE
    const denyNet = isDir ? DENY_DIR : DENY_FILE
    // deny 失败不阻断：写保护缺失按已知边界记录在案，不放大读
    runCapture('icacls.exe', [gitPath, '/deny', `${SANDBOX_ACCOUNT}:${denyOff}`])
    runCapture('icacls.exe', [gitPath, '/deny', `${NET_ACCOUNT}:${denyNet}`])
  }
  ensuredDirs.set(key, birth)
  persistEnsuredDirs()
  return true
}

function failClosed(message) {
  return {
    ok: false,
    output: `命令沙箱（失败安全，未执行）: ${message}`,
    sandboxed: false,
    failClosed: true
  }
}

// 解析 helper 的 stdout 协议（导出以便单测）：
//   OK <exitCode> <timedOut:0|1> <outputBase64>
//   ERR <message>
function parseHelperLine(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const line = lines.length ? lines[lines.length - 1] : ''
  if (line.startsWith('ERR ')) return { ok: false, error: line.slice(4) }
  if (!line.startsWith('OK ')) return { ok: false, error: 'helper 无有效输出' }
  const parts = line.slice(3).split(' ')
  const exitCode = parseInt(parts[0], 10)
  const timedOut = parts[1] === '1'
  const b64 = parts.slice(2).join(' ')
  let output = ''
  try {
    output = Buffer.from(b64, 'base64').toString('utf8')
  } catch {
    output = ''
  }
  return { ok: true, exitCode: Number.isFinite(exitCode) ? exitCode : -1, timedOut, output }
}

// 沙箱账号可用性（阶段 2/3）：isReady 只查文件三件套，账号被删/密码失效时文件仍在。
// decide() 层（弹卡/免确认）与 executor 层（执行）都要感知，fail closed 口径一致：
// 账号缺失 → 不免确认、不执行，绝不回退普通权限（引入方案 §3.5）。
// 阶段 3：offline/net 两个账号各自独立探测（net 账号仅在联网档路由时要求在线）。
const ACCOUNT_PROBE_TTL = 30000
const ACCOUNT_DEGRADE_TTL = 60000
const accountStates = {
  offline: { ok: null, checkedAt: 0, degradedUntil: 0 },
  net: { ok: null, checkedAt: 0, degradedUntil: 0 }
}

function accountExists(account) {
  const name = account === 'net' ? NET_ACCOUNT : SANDBOX_ACCOUNT
  try {
    const r = cp.spawnSync('net.exe', ['user', name], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000
    })
    return r.status === 0
  } catch {
    return false
  }
}

// 账号探测（30s 缓存）；被降级标记后 60s 内直接按不可用处理，到期重新探测（自愈）。
function accountReady(account = 'offline') {
  const state = accountStates[account === 'net' ? 'net' : 'offline']
  const now = Date.now()
  if (now < state.degradedUntil) return false
  if (state.ok === null || now - state.checkedAt > ACCOUNT_PROBE_TTL) {
    state.ok = accountExists(account)
    state.checkedAt = now
  }
  return state.ok
}

// helper 执行失败（登录失败/异常退出）即降级：下一次决策立即按不可用处理，不等缓存过期
function markDegraded(account = 'offline') {
  const state = accountStates[account === 'net' ? 'net' : 'offline']
  state.ok = false
  state.checkedAt = Date.now()
  state.degradedUntil = Date.now() + ACCOUNT_DEGRADE_TTL
}

// 决策层与执行层共用的可用性口径：文件三件套 + 指定账号在线。
// 联网档额外要求防火墙已升级为「唯一出口=回环代理」：旧安装只放行 80/443，
// 若继续路由 net 会绕过域名白名单，因此按不可用处理（fail closed）。
function netFirewallReady() {
  try {
    const raw = fs.readFileSync(setupResultFile(), 'utf8').replace(/^\uFEFF/, '')
    const payload = JSON.parse(raw)
    return !!payload && payload.ok === true && Number(payload.proxyPort) === NET_PROXY_PORT
  } catch {
    return false
  }
}

function isUsable(account = 'offline') {
  if (!isReady() || !accountReady(account)) return false
  if (account === 'net') return netFirewallReady()
  return true
}

// 测试注入口：清空可用性缓存与降级标记
function resetUsability() {
  for (const key of Object.keys(accountStates)) {
    accountStates[key] = { ok: null, checkedAt: 0, degradedUntil: 0 }
  }
}

// 沙箱账号 profile 相关变量由 helper 生成（指向沙箱账号自身目录）；
// 白名单透传时剔除真实用户的 profile 变量，避免指向沙箱账号不可读的路径。
const PROFILE_VARS = new Set([
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'HOMEDRIVE',
  'HOMEPATH',
  'PSMODULEPATH'
])

function run({ command, cwd, timeoutMs = 60000, account = 'offline', proxyUrl = null }) {
  return new Promise((resolve) => {
    if (!isReady()) {
      return resolve(failClosed('沙箱未就绪（未安装或组件缺失，设置 → 智能任务 → 命令沙箱）'))
    }
    if (!accountReady(account)) {
      const label =
        account === 'net'
          ? '沙箱联网账号不可用（联网档未安装或账号被删除）——拒绝执行，不回退普通权限'
          : '沙箱账号不可用（账号被删除或登录失败）——拒绝执行，不回退普通权限'
      return resolve(failClosed(label))
    }
    if (account === 'net' && !netFirewallReady()) {
      return resolve(
        failClosed(
          '联网档防火墙规则未升级（旧规则允许任意域名直连 443）——请在设置页重新启用命令沙箱'
        )
      )
    }
    if (account === 'net' && !proxyUrl) {
      return resolve(failClosed('联网白名单代理未启动——拒绝直连，不回退普通权限'))
    }
    if (!ensureDirAcl(cwd)) {
      return resolve(failClosed('授权目录沙箱 ACL 配置失败（目录非当前用户属主或不可写）'))
    }
    const acct =
      account === 'net'
        ? { name: NET_ACCOUNT, pwfile: netPasswordFile() }
        : { name: SANDBOX_ACCOUNT, pwfile: passwordFile() }
    const outPath = path.join(
      SWAP_DIR,
      `out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`
    )
    const env = sanitizeChildEnv()
    if (account === 'net') {
      // 联网账号唯一的系统边界是回环代理；把代理地址显式交给子进程。
      // 不尊重这些变量的客户端会直连失败（防火墙已封），不会绕过白名单。
      Object.assign(env, proxyEnv(proxyUrl))
    }
    const envArgs = []
    for (const [name, value] of Object.entries(env)) {
      if (PROFILE_VARS.has(name.toUpperCase())) continue
      envArgs.push('--env', `${name}=${value}`)
    }
    const encoded = Buffer.from(String(command), 'utf8').toString('base64')
    const child = cp.execFile(
      helperPath(),
      [
        '--account',
        acct.name,
        '--pwfile',
        acct.pwfile,
        '--cwd',
        cwd || SWAP_DIR,
        '--out',
        outPath,
        '--timeout',
        String(timeoutMs),
        '--cmd',
        encoded,
        ...envArgs
      ],
      {
        timeout: timeoutMs + 20000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8'
      },
      (err, stdout) => {
        const parsed = parseHelperLine(stdout)
        if (!parsed.ok) {
          // helper 层失败（登录失败/exe 损坏/异常退出）→ 降级：后续决策立即按不可用处理
          markDegraded(account)
          const detail =
            parsed.error + (err && !err.killed ? `（${String(err.message).slice(0, 120)}）` : '')
          return resolve(failClosed(`helper 执行失败: ${String(detail).slice(0, 300)}`))
        }
        if (parsed.timedOut) {
          const note = `命令超时被终止(${Math.round(timeoutMs / 1000)}s)`
          return resolve({
            ok: false,
            output: parsed.output ? `${note}\n${parsed.output}` : note,
            sandboxed: true
          })
        }
        resolve({ ok: parsed.exitCode === 0, output: parsed.output || '(无输出)', sandboxed: true })
      }
    )
    processRegistry.track(child)
  })
}

// 测试注入口：重置目录缓存
function resetDirCache() {
  ensuredDirs = null
  try {
    fs.rmSync(ensuredDirsFile(), { force: true })
  } catch {
    // 文件不存在即可
  }
}

module.exports = {
  run,
  isReady,
  isUsable,
  netFirewallReady,
  markDegraded,
  resetUsability,
  ensureDirAcl,
  parseHelperLine,
  resetDirCache
}
