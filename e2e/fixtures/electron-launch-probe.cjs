// CI 诊断探针 v5：
// 1) 打印会话信息（SESSIONNAME / qwinsta）——验证 runner 是否有无交互桌面（Chromium 在无桌面会话会初始化挂死）
// 2) 应用裸启动 300s 流式观察：区分「慢初始化」与「会话级挂死」
// 3) kill 后读取 userData 树与 logs/runtime.log 尾部
const { spawn, execSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const electron = path.join('node_modules', 'electron', 'dist', 'electron.exe')
const extraArgs = (process.env.MINIAGENT_E2E_ELECTRON_ARGS || '')
  .split(' ')
  .map((s) => s.trim())
  .filter(Boolean)

console.log('[env] SESSIONNAME =', process.env.SESSIONNAME)
console.log('[env] USERPROFILE =', process.env.USERPROFILE)
try {
  console.log('[env] qwinsta:')
  console.log(String(execSync('qwinsta', { encoding: 'utf8' })).slice(0, 800))
} catch (e) {
  console.log('[env] qwinsta failed:', String(e).slice(0, 160))
}

;(async () => {
  const t0 = Date.now()
  const userData = path.join(os.tmpdir(), `miniagent-probe-${Date.now()}`)
  console.log(`[S] spawn app, userData=${userData}`)
  const child = spawn(electron, ['.', ...extraArgs], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MINIAGENT_USER_DATA: userData,
      ELECTRON_ENABLE_LOGGING: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', (d) =>
    d
      .toString()
      .split('\n')
      .forEach(
        (line) =>
          line.trim() && console.log(`[S out +${Date.now() - t0}ms]`, line.trim().slice(0, 240))
      )
  )
  child.stderr.on('data', (d) =>
    d
      .toString()
      .split('\n')
      .forEach(
        (line) =>
          line.trim() && console.log(`[S err +${Date.now() - t0}ms]`, line.trim().slice(0, 400))
      )
  )
  child.on('exit', (code, signal) =>
    console.log(`[S] EXITED +${Date.now() - t0}ms code=${code} signal=${signal}`)
  )
  const timer = setInterval(() => {
    let dirs = '(missing)'
    try {
      dirs = fs.readdirSync(userData).join(',') || '(empty)'
    } catch {}
    console.log(
      `[S ping +${Date.now() - t0}ms] alive=${child.exitCode === null} userData=[${dirs}]`
    )
  }, 30000)
  await new Promise((r) => setTimeout(r, 300000))
  clearInterval(timer)
  console.log(`[S] ALIVE after 300s: ${child.exitCode === null}`)
  child.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 1500))

  const walk = (dir, depth = 0) => {
    if (depth > 4) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, depth + 1)
      else console.log(`[file] ${path.relative(userData, full)} (${e.size}B)`)
    }
  }
  try {
    console.log('[post] userData tree:')
    walk(userData)
  } catch (e) {
    console.log('[post] walk failed:', String(e).slice(0, 160))
  }
  const logPath = path.join(userData, 'logs', 'runtime.log')
  if (fs.existsSync(logPath)) {
    console.log('[post] runtime.log tail:')
    console.log(fs.readFileSync(logPath, 'utf8').split('\n').slice(-40).join('\n').slice(0, 6000))
  } else {
    console.log('[post] runtime.log NOT FOUND at', logPath)
  }
  console.log('PROBE_RESULT=DIAGNOSTIC_DONE')
  process.exit(0)
})()
