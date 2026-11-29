// CI 诊断探针 v2：两阶段定位 Electron 在 runner 上的启动卡点。
// 阶段 A：脱离 playwright 直接 spawn 应用，ELECTRON_ENABLE_LOGGING=1 打印应用 stderr，
//         观察应用本体是否能完成启动（出现主窗口/退出码）。
// 阶段 B：playwright _electron.launch（原路径），确认管道引导是否仍卡死。
const { spawn } = require('child_process')
const path = require('path')
const os = require('os')

const electron = path.join('node_modules', 'electron', 'dist', 'electron.exe')
const extraArgs = (process.env.MINIAGENT_E2E_ELECTRON_ARGS || '')
  .split(' ')
  .map((s) => s.trim())
  .filter(Boolean)

function phaseA() {
  return new Promise((resolve) => {
    const t0 = Date.now()
    console.log(`[A] standalone spawn: ${electron} . ${extraArgs.join(' ')}`)
    const child = spawn(electron, ['.', ...extraArgs], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MINIAGENT_USER_DATA: path.join(os.tmpdir(), `miniagent-probeA-${Date.now()}`),
        ELECTRON_ENABLE_LOGGING: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = 0
    child.stdout.on('data', (d) => {
      if (out < 30) console.log(`[A out +${Date.now() - t0}ms]`, d.toString().trim().slice(0, 240))
      out++
    })
    child.stderr.on('data', (d) => {
      if (out < 30) console.log(`[A err +${Date.now() - t0}ms]`, d.toString().trim().slice(0, 240))
      out++
    })
    child.on('exit', (code, signal) =>
      console.log(`[A] EXITED +${Date.now() - t0}ms code=${code} signal=${signal}`)
    )
    setTimeout(() => {
      console.log(`[A] ALIVE after 25s: ${child.exitCode === null}, pid=${child.pid}`)
      child.kill()
      resolve()
    }, 25000)
  })
}

async function phaseB() {
  const { _electron } = require('playwright-core')
  const t0 = Date.now()
  try {
    const app = await _electron.launch({
      args: ['.', ...extraArgs],
      cwd: process.cwd(),
      timeout: 25000,
      env: {
        ...process.env,
        MINIAGENT_USER_DATA: path.join(os.tmpdir(), `miniagent-probeB-${Date.now()}`),
        ELECTRON_ENABLE_LOGGING: '1'
      },
      logger: {
        isEnabled: () => true,
        log: (name, severity, message) =>
          console.log(
            `[B ${Date.now() - t0}ms] ${name} ${severity}: ${String(message).slice(0, 200)}`
          )
      }
    })
    console.log(`[B] LAUNCH OK in ${Date.now() - t0}ms, windows=${app.windows().length}`)
    await app.close()
    return true
  } catch (e) {
    console.log(`[B] LAUNCH FAILED after ${Date.now() - t0}ms`)
    console.log(String((e && e.message) || e).slice(0, 2500))
    return false
  }
}

;(async () => {
  await phaseA()
  const ok = await phaseB()
  console.log(`PROBE_RESULT=${ok ? 'OK' : 'FAILED'}`)
  process.exit(ok ? 0 : 1)
})()
