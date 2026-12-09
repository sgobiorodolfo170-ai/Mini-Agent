// 命令沙箱 · 域名级联网白名单（E3）：本机回环 HTTP/HTTPS 代理。
//
// 背景（docs/项目沙箱机制引入方案 §10.5）：阶段 3 的联网账号只按端口放行 80/443，
// 任意域名的 443 都可达，等于没有域名边界。这里把联网账号的唯一出口收敛到
// 127.0.0.1:<port> 上的本机代理：代理按域名白名单放行，其余一律 403；
// 防火墙规则由 setup-script 同步改为「只留代理端口」。
//
// 这是一个最小 HTTP 代理：只实现两种形态——CONNECT（HTTPS 隧道）与 absolute-form
// 的明文 HTTP 请求。不做缓存、鉴权、PAC、WebSocket 升级；够 curl / npm / pip / git
// 这类尊重 HTTP_PROXY 的客户端使用。不尊重代理环境变量的客户端会直连失败（fail closed），
// 不会绕过白名单。
const http = require('node:http')
const net = require('node:net')
const crypto = require('node:crypto')
const { NET_PROXY_HOST, NET_PROXY_PORT } = require('./paths')

// 默认白名单只覆盖「装依赖 / 拉代码」最常见的目标；用户可在设置页增删。
// 裸域名只匹配自身；子域要写 *.example.com。
const DEFAULT_NET_ALLOWLIST = Object.freeze([
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'npmjs.org',
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'pypi.org',
  'files.pythonhosted.org',
  'nodejs.org',
  'cdn.jsdelivr.net'
])

const MAX_CONNECTIONS = 64
const CONNECT_TIMEOUT_MS = 60000
const UPSTREAM_TIMEOUT_MS = 30000

function normalizeHost(value) {
  let host = String(value == null ? '' : value)
    .trim()
    .toLowerCase()
  if (!host) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    try {
      host = new URL(host).hostname
    } catch {
      return ''
    }
  }
  host = host.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host || /[\s/\\]/.test(host)) return ''
  return host
}

// 支持数组、换行/逗号/分号分隔的字符串；'*.example.com' 表示子域。
// null/undefined 取默认白名单；空字符串表示「一个都不允许」（用户显式清空）。
function parseAllowlist(raw) {
  if (raw == null) return DEFAULT_NET_ALLOWLIST.slice()
  const text = Array.isArray(raw) ? raw.join('\n') : String(raw)
  const out = []
  const seen = new Set()
  for (const line of text.split(/[\n,;]+/)) {
    let entry = line.trim().toLowerCase()
    if (!entry || entry.startsWith('#')) continue
    let wildcard = false
    if (entry.startsWith('*.')) {
      wildcard = true
      entry = entry.slice(2)
    }
    entry = normalizeHost(entry)
    if (!entry) continue
    const key = (wildcard ? '*.' : '') + entry
    if (seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

function hostAllowed(host, allowlist) {
  const target = normalizeHost(host)
  if (!target) return false
  for (const entry of allowlist || []) {
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(2)
      if (target.length > suffix.length && target.endsWith('.' + suffix)) return true
    } else if (target === entry) {
      return true
    }
  }
  return false
}

// CONNECT 的 authority 形如 example.com:443；IPv6 是 [::1]:443。
function parseAuthority(value) {
  const text = String(value == null ? '' : value).trim()
  if (!text) return null
  let host = text
  let port = 443
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end < 0) return null
    host = text.slice(0, end + 1)
    if (text.length > end + 1) {
      if (text[end + 1] !== ':') return null
      port = Number(text.slice(end + 2))
    }
  } else {
    const idx = text.lastIndexOf(':')
    if (idx > 0) {
      host = text.slice(0, idx)
      port = Number(text.slice(idx + 1))
    }
  }
  host = normalizeHost(host)
  if (!host) return null
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function createNetProxy({
  host = NET_PROXY_HOST,
  port = NET_PROXY_PORT,
  allowlist = null,
  token = '',
  onEvent = null
} = {}) {
  let list = parseAllowlist(allowlist)
  let server = null
  let starting = null
  let listenPort = null
  let authToken = String(token || '')
  let eventSink = onEvent
  const sockets = new Set()

  function emit(type, detail) {
    if (typeof eventSink !== 'function') return
    try {
      eventSink({ type, at: Date.now(), ...detail })
    } catch {
      // 日志失败不影响代理
    }
  }

  // 回环端口对同机所有账号可见；用随机 token 把「离线账号误用代理」也挡掉。
  // 支持标准 Basic（客户端把 token 写在代理 URL 的密码位）与 Bearer 两种写法。
  function authorized(req) {
    if (!authToken) return true
    const header = String((req.headers && req.headers['proxy-authorization']) || '')
    if (header === `Bearer ${authToken}`) return true
    const basic = header.match(/^Basic\s+(.+)$/i)
    if (!basic) return false
    try {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8')
      const idx = decoded.indexOf(':')
      return idx >= 0 && decoded.slice(idx + 1) === authToken
    } catch {
      return false
    }
  }

  function denyAuth(res) {
    res.writeHead(407, {
      'content-type': 'text/plain; charset=utf-8',
      'proxy-authenticate': 'Basic realm="Mini-Agent Sandbox"',
      connection: 'close'
    })
    res.end('代理需要认证：请使用沙箱注入的 HTTP_PROXY 地址')
  }

  function deny(res, hostName) {
    emit('blocked', { host: hostName })
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
    res.end(`域名不在沙箱联网白名单: ${hostName}\n可在 设置 → 智能任务 → 命令沙箱 中调整白名单。`)
  }

  function onRequest(req, res) {
    if (!authorized(req)) {
      denyAuth(res)
      return
    }
    let target = null
    try {
      target = new URL(String(req.url || ''))
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('代理只接受 absolute-form 请求（http://host/path）')
      return
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('HTTPS 请使用 CONNECT 隧道')
      return
    }
    if (!hostAllowed(target.hostname, list)) {
      deny(res, target.hostname)
      return
    }
    emit('allow', { host: target.hostname, port: Number(target.port) || 80 })
    const headers = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']
    headers.host = target.host
    const upstream = http.request(
      {
        host: target.hostname,
        port: Number(target.port) || 80,
        method: req.method,
        path: target.pathname + target.search,
        headers,
        timeout: UPSTREAM_TIMEOUT_MS
      },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers)
        up.pipe(res)
      }
    )
    upstream.on('timeout', () => upstream.destroy(new Error('上游超时')))
    upstream.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`代理上游失败: ${error.message}`)
      } else {
        res.destroy()
      }
    })
    req.pipe(upstream)
  }

  function onConnect(req, clientSocket, head) {
    if (!authorized(req)) {
      clientSocket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Mini-Agent Sandbox"\r\nConnection: close\r\n\r\n'
      )
      return
    }
    const parsed = parseAuthority(req.url)
    if (!parsed) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    if (!hostAllowed(parsed.host, list)) {
      emit('blocked', { host: parsed.host, port: parsed.port })
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n域名不在沙箱联网白名单: ${parsed.host}\n`
      )
      return
    }
    emit('allow', { host: parsed.host, port: parsed.port })
    const upstream = net.connect({ host: parsed.host, port: parsed.port })
    let settled = false
    const closeBoth = () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
      if (!upstream.destroyed) upstream.destroy()
    }
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy(new Error('连接超时')))
    clientSocket.setTimeout(CONNECT_TIMEOUT_MS, () => clientSocket.destroy())
    upstream.once('connect', () => {
      settled = true
      clientSocket.write(
        'HTTP/1.1 200 Connection Established\r\nProxy-Agent: Mini-Agent-Sandbox\r\n\r\n'
      )
      if (head && head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', (error) => {
      emit('error', { host: parsed.host, port: parsed.port, message: error.message })
      if (!settled) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      } else {
        closeBoth()
      }
    })
    clientSocket.on('error', closeBoth)
    clientSocket.on('close', () => upstream.destroy())
    upstream.on('close', () => clientSocket.destroy())
  }

  function status() {
    const url = server ? `http://${host}:${listenPort || port}` : null
    return {
      running: !!server,
      host,
      port: listenPort || port,
      url,
      authUrl:
        url && authToken ? `http://miniagent:${authToken}@${host}:${listenPort || port}` : url,
      allowlist: list.slice()
    }
  }

  function start() {
    if (server) return Promise.resolve(status())
    if (starting) return starting
    starting = new Promise((resolve, reject) => {
      const s = http.createServer(onRequest)
      s.on('connect', onConnect)
      s.on('connection', (socket) => {
        if (sockets.size >= MAX_CONNECTIONS) {
          socket.destroy()
          return
        }
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
      })
      s.on('clientError', (_error, socket) => {
        if (socket && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      })
      s.once('error', (error) => {
        starting = null
        try {
          s.close()
        } catch {
          // 未监听时 close 可能抛，忽略
        }
        reject(new Error(`联网白名单代理启动失败（${host}:${port}）：${error.message}`))
      })
      s.listen(port, host, () => {
        server = s
        listenPort = s.address().port
        starting = null
        emit('started', { host, port: listenPort })
        resolve(status())
      })
    })
    return starting
  }

  function stop() {
    if (!server) return Promise.resolve()
    const s = server
    server = null
    listenPort = null
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // 已关闭
      }
    }
    sockets.clear()
    return new Promise((resolve) => {
      s.close(() => {
        emit('stopped', { host, port })
        resolve()
      })
    })
  }

  function setAllowlist(next) {
    list = parseAllowlist(next)
    return list.slice()
  }

  function setEventSink(next) {
    eventSink = next
  }

  return { start, stop, status, setAllowlist, setEventSink, _hostAllowed: hostAllowed }
}

// 进程级单例：代理无状态、按任务复用；不让每次 run_command 都重新监听端口。
let singleton = null

async function ensureNetProxy({ allowlist = null, onEvent = null } = {}) {
  if (!singleton) {
    singleton = createNetProxy({
      allowlist,
      onEvent,
      // 每个进程一个随机 token：只有拿到沙箱环境变量的命令能用代理。
      token: crypto.randomBytes(16).toString('hex')
    })
  } else {
    singleton.setAllowlist(allowlist)
    if (onEvent) singleton.setEventSink(onEvent)
  }
  await singleton.start()
  return singleton
}

function stopNetProxy() {
  if (!singleton) return Promise.resolve()
  const current = singleton
  singleton = null
  return current.stop()
}

function getNetProxy() {
  return singleton
}

module.exports = {
  DEFAULT_NET_ALLOWLIST,
  MAX_CONNECTIONS,
  normalizeHost,
  parseAllowlist,
  hostAllowed,
  parseAuthority,
  createNetProxy,
  ensureNetProxy,
  stopNetProxy,
  getNetProxy
}
