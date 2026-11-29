// CI 诊断探针 v4：两段定位 Electron 在 runner 上的启动卡点。
// 段 1：ELECTRON_RUN_AS_NODE 逐个计时 require 嫌疑模块（原生模块加载挂死？）
// 段 2：应用裸启动 240s 流式观察输出（慢初始化 or 会话级挂死），结束后读 userData 运行日志。
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const electron = path.join('node_modules', 'electron', 'dist', 'electron.exe')
const extraArgs = (process.env.MINIAGENT_E2E_ELECTRON_ARGS || '')
  .split(' ')
  .map((s) => s.trim())
  .filter(Boolean)

function runChild(args, envExtra, waitMs, tag) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const child = spawn(electron, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let done = false
    child.stdout.on('data', (d) =>
      d
        .toString()
        .split('\n')
        .forEach(
          (line) =>
            line.trim() &&
            console.log(`[${tag} out +${Date.now() - t0}ms]`, line.trim().slice(0, 220))
        )
    )
    child.stderr.on('data', (d) =>
      d
        .toString()
        .split('\n')
        .forEach(
          (line) =>
            line.trim() &&
            console.log(`[${tag} err +${Date.now() - t0}ms]`, line.trim().slice(0, 400))
        )
    )
    child.on('exit', (code, signal) => {
      done = true
      console.log(`[${tag}] EXITED +${Date.now() - t0}ms code=${code} signal=${signal}`)
      resolve()
    })
    setTimeout(() => {
      if (!done) {
        console.log(`[${tag}] STILL ALIVE after ${waitMs}ms — killing`)
        child.kill('SIGKILL')
        setTimeout(resolve, 1500)
      }
    }, waitMs)
  })
}

const userData = path.join(os.tmpdir(), `miniagent-probe-${Date.now()}`)

;(async () => {
  // 段 1：RUN_AS_NODE 计时加载嫌疑模块
  const stage1 = `
const t0 = Date.now()
const mods = ['node:sqlite', 'node-forge', 'faiss-node', 'onnxruntime-node']
for (const m of mods) {
  console.log('[req] ' + m + ' begin @' + (Date.now() - t0))
  try { require(m); console.log('[req] ' + m + ' ok @' + (Date.now() - t0)) }
  catch (e) { console.log('[req] ' + m + ' FAIL: ' + String(e && e.message).slice(0, 200)) }
}
console.log('[req] ALL DONE @' + (Date.now() - t0))
`
  console.log('[S1] ELECTRON_RUN_AS_NODE timed requires')
  await runChild(['-e', stage1], { ELECTRON_RUN_AS_NODE: '1' }, 90000, 'S1')

  // 段 2：应用裸启动 240s
  console.log(`[S2] app boot watch 240s, userData=${userData}`)
  const t0 = Date.now()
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
          line.trim() && console.log(`[S2 out +${Date.now() - t0}ms]`, line.trim().slice(0, 240))
      )
  )
  child.stderr.on('data', (d) =>
    d
      .toString()
      .split('\n')
      .forEach(
        (line) =>
          line.trim() && console.log(`[S2 err +${Date.now() - t0}ms]`, line.trim().slice(0, 400))
      )
  )
  child.on('exit', (code, signal) =>
    console.log(`[S2] EXITED +${Date.now() - t0}ms code=${code} signal=${signal}`)
  )
  let booted = false
  const timer = setInterval(() => {
    const dirs = fs.existsSync(userData) ? fs.readdirSync(userData).join(',') : '(missing)'
    console.log(
      `[S2 ping +${Date.now() - t0}ms] alive=${child.exitCode === null} userData=[${dirs}]`
    )
  }, 30000)
  await new Promise((r) => setTimeout(r, 240000))
  clearInterval(timer)
  console.log(`[S2] ALIVE after 240s: ${child.exitCode === null}`)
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
