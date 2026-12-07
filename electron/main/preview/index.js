// 本地预览服务（Onlook 引入方案 P4）：为画布帧启动项目的 dev server，并维护端口台账。
// 与 terminal.js 的区别：这是一个长驻子进程（不是一条命令），需要 ready 探针、日志环形缓冲与崩溃退避。
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const { spawn } = require('node:child_process')

const MAX_LOG_LINES = 200
const READY_TIMEOUT_MS = 60_000
const READY_STABLE_MS = 600
const MAX_RESTARTS = 3

const MANAGERS = {
  npm: { command: 'npm', run: ['run'] },
  pnpm: { command: 'pnpm', run: ['run'] },
  yarn: { command: 'yarn', run: [] },
  bun: { command: 'bun', run: ['run'] }
}

function detectManager(dir) {
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn'
  if (fs.existsSync(path.join(dir, 'bun.lockb')) || fs.existsSync(path.join(dir, 'bun.lock')))
    return 'bun'
  return 'npm'
}

/** 从 package.json 找出可用的启动脚本，优先 dev / develop / start。 */
function detectScript(dir) {
  const manifestPath = path.join(dir, 'package.json')
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    return { ok: false, reason: '项目根目录没有可读取的 package.json' }
  }
  const scripts = (manifest && manifest.scripts) || {}
  const preferred = ['dev', 'develop', 'start', 'serve', 'preview']
  const name = preferred.find(
    (key) => typeof scripts[key] === 'string' && scripts[key].trim() !== ''
  )
  if (!name) return { ok: false, reason: 'package.json 没有 dev / start / serve 脚本' }
  return { ok: true, script: name, command: scripts[name], manager: detectManager(dir) }
}

function freePort(preferred) {
  const attempt = (port) =>
    new Promise((resolve) => {
      const server = net.createServer()
      server.once('error', () => resolve(null))
      server.once('listening', () => {
        const actual = server.address().port
        server.close(() => resolve(actual))
      })
      server.listen(port, '127.0.0.1')
    })
  return (async () => {
    const wanted = Number(preferred)
    if (Number.isInteger(wanted) && wanted > 0) {
      const taken = await attempt(wanted)
      // 端口被占用时换一个，而不是让 dev server 自己报错退出
      if (taken === wanted) return wanted
    }
    return attempt(0)
  })()
}

/** 谁在监听这个端口：用于杀掉脱离进程树的孙进程。查不到返回 null。 */
function listenerPid(port) {
  if (!Number.isInteger(port) || port <= 0) return null
  try {
    const { execFileSync } = require('node:child_process')
    const netstat = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'netstat.exe')
      : 'netstat.exe'
    const output = execFileSync(netstat, ['-ano', '-p', 'TCP'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000
    })
    for (const line of output.split(String.fromCharCode(10))) {
      if (!/LISTENING/i.test(line)) continue
      const fields = line.trim().split(/\s+/)
      if (!fields[1] || !fields[1].endsWith(':' + String(port))) continue
      const pid = Number(fields[fields.length - 1])
      if (Number.isInteger(pid) && pid > 0) return pid
    }
  } catch {
    return null
  }
  return null
}

function probe(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: '/', timeout: timeoutMs },
      (response) => {
        // 任何 HTTP 响应都算"服务已监听"；4xx/5xx 是应用自己的事，不是没起来
        response.resume()
        resolve(true)
      }
    )
    request.on('timeout', () => {
      request.destroy()
      resolve(false)
    })
    request.on('error', () => resolve(false))
  })
}

async function waitReady(port, { signal, timeoutMs = READY_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs
  let firstAnsweredAt = null
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return false
    if (await probe(port)) {
      if (firstAnsweredAt === null) firstAnsweredAt = Date.now()
      // 连续两次都通，避免把"启动中的错误页"当成就绪
      if (Date.now() - firstAnsweredAt >= READY_STABLE_MS) return true
    } else {
      firstAnsweredAt = null
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

function createPreviewService({ broadcast, commandFor = null } = {}) {
  /** projectId -> entry */
  const entries = new Map()

  function emit(projectId, patch) {
    if (!broadcast) return
    const entry = entries.get(projectId)
    broadcast('canvas:preview', {
      projectId,
      ...(entry ? publicState(entry) : { state: 'stopped' }),
      ...patch
    })
  }

  function publicState(entry) {
    return {
      state: entry.state,
      port: entry.port,
      url: entry.url,
      script: entry.script,
      manager: entry.manager,
      pid: entry.child ? entry.child.pid : null,
      restarts: entry.restarts,
      error: entry.error,
      logs: entry.logs.slice(-40)
    }
  }

  function pushLog(entry, stream, chunk) {
    const text = String(chunk).split(/\r?\n/)
    for (const line of text) {
      if (line === '') continue
      entry.logs.push({ stream, line: line.slice(0, 500), at: Date.now() })
    }
    while (entry.logs.length > MAX_LOG_LINES) entry.logs.shift()
    emit(entry.projectId, { type: 'log', lines: text.filter(Boolean).slice(-5) })
  }

  /** 结束进程树并等待它真的退出：调用方（stop/dispose）返回后目录应可被删除。 */
  function kill(entry) {
    const child = entry.child
    entry.child = null
    if (!child || child.killed) return Promise.resolve()
    const exited = new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      child.once('exit', finish)
      child.once('error', finish)
      // 兜底：Windows 上 taskkill 失败时也不无限等待
      setTimeout(finish, 4000)
    })
    try {
      if (process.platform === 'win32') {
        // 先按端口找监听者：npm 经由 cmd.exe 起 node，孙进程可能脱离 /T 的树杀
        const portPid = listenerPid(entry.port)
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).once(
          'exit',
          () => {
            if (portPid && portPid !== child.pid) {
              spawn('taskkill', ['/pid', String(portPid), '/T', '/F'], { windowsHide: true }).once(
                'exit',
                () => {}
              )
            }
          }
        )
      } else {
        child.kill('SIGTERM')
      }
    } catch {
      try {
        child.kill()
      } catch {
        // 进程可能已经退出
      }
    }
    return exited
  }

  async function start(projectId, { dir, port, script } = {}) {
    const id = String(projectId || '')
    if (!id) return { ok: false, reason: '缺少项目 id' }
    if (!dir || !fs.existsSync(dir)) return { ok: false, reason: '项目目录不存在' }
    const existing = entries.get(id)
    if (existing && existing.state === 'running' && existing.child) {
      return { ok: true, ...publicState(existing) }
    }
    if (existing) await kill(existing)

    const detected = detectScript(dir)
    if (!detected.ok) {
      entries.set(id, {
        projectId: id,
        dir,
        state: 'failed',
        error: detected.reason,
        logs: [],
        restarts: 0
      })
      emit(id, { state: 'failed', error: detected.reason })
      return { ok: false, reason: detected.reason }
    }
    const manager = MANAGERS[detected.manager] || MANAGERS.npm
    const scriptName = String(script || detected.script)
    // 优先复用上次的端口：帧存的是绝对地址，端口一变所有帧都会指向空处。
    const lastPort = existing && existing.port ? existing.port : port
    const chosenPort = await freePort(lastPort)
    const args = [...manager.run, scriptName]
    // 显式传端口：Vite / Next / CRA 都认 PORT
    const env = { ...process.env, PORT: String(chosenPort), BROWSER: 'none', FORCE_COLOR: '0' }
    const override =
      typeof commandFor === 'function' ? commandFor({ dir, script: scriptName }) : null
    const bin = override ? override.command : manager.command
    const binArgs = override ? override.args : args

    const entry = {
      projectId: id,
      dir,
      state: 'starting',
      port: chosenPort,
      url: null,
      script: scriptName,
      manager: detected.manager,
      child: null,
      logs: [],
      restarts: 0,
      error: null,
      stoppedByUser: false,
      token: 0
    }
    entries.set(id, entry)
    emit(id, { state: 'starting', port: chosenPort })

    const token = ++entry.token
    // Windows 上 npm/pnpm/yarn 是 .cmd 批处理，必须经 cmd.exe；用固定参数列表而非 shell 拼接，
    // 避免 Node 的 DEP0190（参数与 shell:true 混用只拼接不转义）。
    const child =
      process.platform === 'win32' && !override
        ? spawn(
            process.env.ComSpec || 'cmd.exe',
            ['/d', '/s', '/c', `"${bin} ${binArgs.join(' ')}"`],
            {
              cwd: dir,
              env,
              windowsHide: true,
              windowsVerbatimArguments: true,
              stdio: ['ignore', 'pipe', 'pipe']
            }
          )
        : spawn(bin, binArgs, {
            cwd: dir,
            env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
          })
    entry.child = child
    child.stdout.on('data', (chunk) => pushLog(entry, 'stdout', chunk))
    child.stderr.on('data', (chunk) => pushLog(entry, 'stderr', chunk))
    child.on('error', (error) => {
      entry.state = 'failed'
      entry.error = String((error && error.message) || error).slice(0, 300)
      emit(id, { state: 'failed', error: entry.error })
    })
    child.on('exit', (code) => {
      if (entry.token !== token) return
      entry.child = null
      if (entry.stoppedByUser) {
        entry.state = 'stopped'
        emit(id, { state: 'stopped' })
        return
      }
      if (entry.state === 'running') {
        entry.state = 'exited'
        entry.error = `预览进程已退出（code=${code}）`
        emit(id, { state: 'exited', error: entry.error })
        return
      }
      entry.state = 'failed'
      entry.error = `预览进程启动失败（code=${code}）`
      emit(id, { state: 'failed', error: entry.error })
    })

    const ready = await waitReady(chosenPort)
    if (entry.token !== token) return { ok: false, reason: '预览已被替换' }
    if (!ready) {
      entry.state = 'timeout'
      entry.error = `等待 http://127.0.0.1:${chosenPort} 就绪超时`
      emit(id, { state: 'timeout', error: entry.error })
      return { ok: false, reason: entry.error, ...publicState(entry) }
    }
    const previousPort =
      existing && existing.port && existing.port !== chosenPort ? existing.port : null
    entry.state = 'running'
    entry.url = `http://127.0.0.1:${chosenPort}/`
    entry.error = null
    emit(id, { state: 'running', url: entry.url })
    return { ok: true, previousPort, ...publicState(entry) }
  }

  async function stop(projectId) {
    const entry = entries.get(String(projectId || ''))
    if (!entry) return { ok: false, reason: '没有正在运行的预览' }
    entry.stoppedByUser = true
    entry.token += 1
    await kill(entry)
    entry.state = 'stopped'
    entry.url = null
    emit(entry.projectId, { state: 'stopped' })
    return { ok: true, ...publicState(entry) }
  }

  function state(projectId) {
    const entry = entries.get(String(projectId || ''))
    return entry ? publicState(entry) : { state: 'stopped', port: null, url: null, logs: [] }
  }

  async function dispose() {
    const pending = []
    for (const entry of entries.values()) {
      entry.stoppedByUser = true
      pending.push(kill(entry))
    }
    entries.clear()
    await Promise.all(pending)
  }

  return { start, stop, state, dispose, detectScript, freePort, waitReady, MAX_RESTARTS }
}

module.exports = {
  listenerPid,
  createPreviewService,
  detectScript,
  detectManager,
  freePort,
  probe,
  waitReady,
  MAX_RESTARTS
}
