// CI 探针：裸启动应用并确认运行日志落盘，避免仅凭进程存活误判初始化成功。
// 观察主脚本 require 链走到哪里停止（runner 上 120s）。
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const electron = path.join('node_modules', 'electron', 'dist', 'electron.exe')
const extraArgs = (process.env.MINIAGENT_E2E_ELECTRON_ARGS || '')
  .split(' ')
  .map((s) => s.trim())
  .filter(Boolean)
const tracerPath = path.resolve('e2e/fixtures/req-tracer.cjs').replace(/\\/g, '/')

;(async () => {
  const t0 = Date.now()
  const userData = path.join(os.tmpdir(), `miniagent-probe-${Date.now()}`)
  const tracerLog = path.join(os.tmpdir(), `miniagent-probe-tracer-${Date.now()}.log`)
  console.log(`[S] spawn app with require tracer (${tracerPath}), userData=${userData}`)
  const child = spawn(electron, ['.', ...extraArgs], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MINIAGENT_USER_DATA: userData,
      MINIAGENT_E2E_TRACER_LOG: tracerLog,
      ELECTRON_ENABLE_LOGGING: '1',
      NODE_OPTIONS: `--require "${tracerPath}"`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let printed = 0
  child.stdout.on('data', (d) =>
    d
      .toString()
      .split('\n')
      .forEach((line) => {
        if (line.trim() && printed < 120) {
          printed++
          console.log(`[S out +${Date.now() - t0}ms]`, line.trim().slice(0, 220))
        }
      })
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
  await new Promise((r) => setTimeout(r, 120000))
  clearInterval(timer)
  const alive = child.exitCode === null
  console.log(`[S] ALIVE after 120s: ${alive}`)
  child.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 1500))
  const logPath = path.join(userData, 'logs', 'runtime.log')
  const runtimeLogReady = fs.existsSync(logPath)
  if (fs.existsSync(tracerLog)) {
    console.log('[post] require tracer tail:')
    console.log(fs.readFileSync(tracerLog, 'utf8').split('\n').slice(-60).join('\n').slice(0, 6000))
  } else {
    console.log('[post] require tracer log NOT FOUND')
  }
  if (runtimeLogReady) {
    console.log('[post] runtime.log tail:')
    console.log(fs.readFileSync(logPath, 'utf8').split('\n').slice(-40).join('\n').slice(0, 5000))
  } else {
    console.log('[post] runtime.log NOT FOUND')
  }
  const ok = alive && runtimeLogReady
  console.log(`PROBE_RESULT=${ok ? 'OK' : 'FAIL'}`)
  process.exit(ok ? 0 : 1)
})()
