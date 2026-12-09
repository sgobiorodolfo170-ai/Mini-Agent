// 命令沙箱 · 阶段 1：安装编排（docs/项目沙箱机制引入方案-2026-11-28.md §3.4）。
// 设置页点「启用」时调用：写 setup.ps1 → UAC 提权运行（用户在系统弹窗中确认）→
// 读取 setup-result.json。失败不阻断应用，只回传错误供设置页展示（对齐
// ensureWindowsFirewall 的提权与幂等经验）。
const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')
const { SETUP_SCRIPT } = require('./setup-script')
const { DEFAULT_NET_ALLOWLIST } = require('./net-proxy')
const {
  SANDBOX_ACCOUNT,
  NET_PROXY_PORT,
  SWAP_DIR,
  sandboxDir,
  helperPath,
  setupResultFile,
  helperSourcePath,
  isReady
} = require('./paths')

function readJsonStripBom(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 提权内层命令行参数（引号逐项包好，兼容路径含空格；导出以便单测）。
function buildElevatedArguments({ ps1, dataDir, appUser, helperSource, helperOut }) {
  const parts = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    ps1,
    '-DataDir',
    dataDir,
    '-AppUser',
    appUser,
    '-Account',
    SANDBOX_ACCOUNT,
    '-SwapDir',
    SWAP_DIR,
    '-ProxyPort',
    String(NET_PROXY_PORT),
    '-HelperSource',
    helperSource,
    '-HelperOut',
    helperOut
  ]
  // 各参数包双引号后拼成单字符串；路径中的双引号字符一律剔除（Windows 路径不会包含）。
  return parts.map((p) => `"${String(p).replace(/"/g, '')}"`).join(' ')
}

async function enable() {
  const dir = sandboxDir()
  fs.mkdirSync(dir, { recursive: true })
  const ps1 = path.join(dir, 'setup.ps1')
  // PowerShell 5.1 对 LF 脚本兼容良好，但统一写 CRLF 最稳。
  fs.writeFileSync(ps1, SETUP_SCRIPT.replace(/\r?\n/g, '\r\n'), 'utf8')
  const helperOut = helperPath()
  const appUser = process.env.USERNAME || os.userInfo().username || ''
  const inner = buildElevatedArguments({
    ps1,
    dataDir: dir,
    appUser,
    helperSource: helperSourcePath(),
    helperOut
  })
  // Start-Process -Verb RunAs 触发 UAC；-Wait 等安装完成；.ExitCode 回传提升进程退出码。
  // 用户点「否」时 Start-Process 抛错，外层 powershell 非零退出 → 按非零回传，
  // 与「等待超时」（无退出码）区分开，不能把取消/失败误报成超时。
  const launcher = `(Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '${inner.replace(
    /'/g,
    "''"
  )}').ExitCode`
  const exitCode = await new Promise((resolve) => {
    cp.execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', launcher],
      { timeout: 360000, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 64 },
      (err, stdout) => {
        if (err && err.killed) return resolve(null)
        if (err) {
          const code = Number.isInteger(err.code)
            ? err.code
            : parseInt(
                String(stdout || '')
                  .trim()
                  .split(/\r?\n/)
                  .pop(),
                10
              )
          return resolve(Number.isFinite(code) && code !== 0 ? code : 1)
        }
        const code = parseInt(
          String(stdout || '')
            .trim()
            .split(/\r?\n/)
            .pop(),
          10
        )
        resolve(Number.isFinite(code) ? code : null)
      }
    )
  })
  const payload = readJsonStripBom(setupResultFile())
  if (payload && payload.ok) {
    return {
      ok: true,
      steps: payload.steps || [],
      account: payload.account || SANDBOX_ACCOUNT,
      netProxyPort: NET_PROXY_PORT
    }
  }
  if (exitCode === 0 && !payload) {
    return { ok: false, error: '安装完成但未找到结果文件（setup-result.json 缺失）' }
  }
  return {
    ok: false,
    error:
      (payload && payload.error) ||
      (exitCode === null
        ? '安装等待超时（6 分钟）'
        : '安装未完成：用户取消了管理员授权（UAC）或安装中途失败')
  }
}

function status() {
  const payload = readJsonStripBom(setupResultFile())
  const installedPort = payload ? Number(payload.proxyPort) : null
  return {
    installed: isReady(),
    account: SANDBOX_ACCOUNT,
    swapDir: SWAP_DIR,
    lastError: payload && payload.ok === false ? payload.error : null,
    // E3：联网档必须重新安装到「只留回环代理端口」的防火墙规则，旧安装直接标为未就绪。
    netProxyPort: NET_PROXY_PORT,
    netFirewallReady: !!payload && payload.ok === true && installedPort === NET_PROXY_PORT,
    defaultNetAllowlist: DEFAULT_NET_ALLOWLIST.slice()
  }
}

// 停用仅切换设置开关（调用方写 agentCommandSandbox='off'），不卸载账号与规则：
// 反复启用避免重复 UAC（引入方案 §3.4）。
function disable() {
  return true
}

module.exports = { enable, disable, status, buildElevatedArguments, readJsonStripBom }
