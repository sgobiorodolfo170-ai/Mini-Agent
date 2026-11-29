// CI 诊断探针 v6：在交互会话（PsExec -i 2）里验证应用可启动。
// 阶段 A：裸启动 60s，检查 userData 是否被创建（=框架初始化完成）
// 阶段 B：playwright _electron.launch 25s，验证调试管道可连接
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const electron = path.join('node_modules', 'electron', 'dist', 'electron.exe')
const extraArgs = (process.env.MINIAGENT_E2E_ELECTRON_ARGS || '')
  .split(' ')
  .map((s) => s.trim())
  .filter(Boolean)

async function phaseA() {
  const t0 = Date.now()
  const userData = path.join(os.tmpdir(), `miniagent-probeA-${Date.now()}`)
  console.log(`[A] spawn app, userData=${userData}`)
  const child = spawn(electron, ['.', ...extraArgs], {
    cwd: process.cwd(),
    env: { ...process.env, MINIAGENT_USER_DATA: userData, ELECTRON_ENABLE_LOGGING: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', (d) =>
    console.log(`[A out +${Date.now() - t0}ms]`, d.toString().trim().slice(0, 200))
  )
  child.stderr.on('data', (d) =>
    console.log(`[A err +${Date.now() - t0}ms]`, d.toString().trim().slice(0, 300))
  )
  const deadline = Date.now() + 60000
  let created = false
  while (Date.now() < deadline) {
    if (fs.existsSync(userData)) {
      try {
        if (fs.readdirSync(userData).length > 0) {
          created = true
          console.log(`[A] userData created +${Date.now() - t0}ms (framework init done)`)
          break
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  const alive = child.exitCode === null
  console.log(`[A] result: created=${created} alive=${alive}`)
  child.kill('SIGKILL')
  return created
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
            `[B ${Date.now() - t0}ms] ${name} ${severity}: ${String(message).slice(0, 160)}`
          )
      }
    })
    console.log(`[B] LAUNCH OK in ${Date.now() - t0}ms, windows=${app.windows().length}`)
    await app.close()
    return true
  } catch (e) {
    console.log(
      `[B] LAUNCH FAILED after ${Date.now() - t0}ms: ${String((e && e.message) || e).slice(0, 400)}`
    )
    return false
  }
}

;(async () => {
  const a = await phaseA()
  const b = a ? await phaseB() : false
  console.log(`PHASE_A=${a ? 'OK' : 'HUNG'} PHASE_B=${b ? 'OK' : 'FAILED'}`)
  console.log(`PROBE_RESULT=${a && b ? 'OK' : 'FAILED'}`)
  process.exit(a && b ? 0 : 1)
})()
