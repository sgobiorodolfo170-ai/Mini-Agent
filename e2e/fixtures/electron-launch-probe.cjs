// CI 诊断探针 v3：裸启动应用 25s → kill → 读取 userData/logs/runtime.log 尾部，
// 用应用自己的运行日志定位它在 runner 上卡死的步骤。
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const electron = path.join('node_modules', 'electron', 'dist', 'electron.exe')
const extraArgs = (process.env.MINIAGENT_E2E_ELECTRON_ARGS || '')
  .split(' ')
  .map((s) => s.trim())
  .filter(Boolean)

;(async () => {
  const t0 = Date.now()
  const userData = path.join(os.tmpdir(), `miniagent-probe-${Date.now()}`)
  console.log(`[A] spawn electron, userData=${userData}`)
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
    console.log(`[A out +${Date.now() - t0}ms]`, JSON.stringify(d.toString().slice(0, 200)))
  )
  child.stderr.on('data', (d) =>
    console.log(`[A err +${Date.now() - t0}ms]`, JSON.stringify(d.toString().slice(0, 400)))
  )
  child.on('exit', (code, signal) =>
    console.log(`[A] EXITED +${Date.now() - t0}ms code=${code} signal=${signal}`)
  )
  await new Promise((r) => setTimeout(r, 25000))
  console.log(`[A] ALIVE after 25s: ${child.exitCode === null}`)
  child.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 1500))

  // userData 后验：列出全部文件并打印运行日志尾部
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
    console.log('[post] walk failed:', String(e).slice(0, 200))
  }
  const logPath = path.join(userData, 'logs', 'runtime.log')
  if (fs.existsSync(logPath)) {
    console.log('[post] runtime.log tail:')
    const lines = fs.readFileSync(logPath, 'utf8').split('\n')
    console.log(lines.slice(-40).join('\n').slice(0, 6000))
  } else {
    console.log('[post] runtime.log NOT FOUND at', logPath)
  }
  console.log('PROBE_RESULT=DIAGNOSTIC_DONE')
  process.exit(0)
})()
