// CI 诊断探针：单独验证 playwright-core 能否连上应用的调试管道。
// 失败时 playwright 的超时错误会附带应用 stderr 捕获，定位 Electron 在 runner 上的启动卡点。
const { _electron } = require('playwright-core')
const path = require('path')
const os = require('os')

;(async () => {
  const t0 = Date.now()
  const extraArgs = (process.env.MINIAGENT_E2E_ELECTRON_ARGS || '')
    .split(' ')
    .map((s) => s.trim())
    .filter(Boolean)
  try {
    const app = await _electron.launch({
      args: ['.', ...extraArgs],
      cwd: process.cwd(),
      timeout: 25000,
      env: {
        ...process.env,
        MINIAGENT_USER_DATA: path.join(os.tmpdir(), `miniagent-probe-${Date.now()}`),
        ELECTRON_ENABLE_LOGGING: '1'
      },
      logger: {
        isEnabled: () => true,
        log: (name, severity, message) =>
          console.log(
            `[pw ${Date.now() - t0}ms] ${name} ${severity}: ${String(message).slice(0, 240)}`
          )
      }
    })
    console.log(`LAUNCH OK in ${Date.now() - t0}ms, windows=${app.windows().length}`)
    await app.close()
    console.log('PROBE_RESULT=OK')
    process.exit(0)
  } catch (e) {
    console.log(`LAUNCH FAILED after ${Date.now() - t0}ms`)
    console.log(String((e && e.message) || e).slice(0, 3000))
    console.log('PROBE_RESULT=FAILED')
    process.exit(1)
  }
})()
