const os = require('node:os')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const Fastify = require('fastify')
const fastifyCookie = require('@fastify/cookie')
const fastifyStatic = require('@fastify/static')
const { WebSocketServer, WebSocket } = require('ws')
const QRCode = require('qrcode')
const { RemoteAuthService } = require('./auth-service')
const { RemoteEventStore } = require('./event-store')
const { RemoteCommandRouter } = require('./router')
const { parseEnvelope, remoteError, secretEqual, tokenHash } = require('./protocol')
const repos = require('../../store/repos')
const certificates = require('./certificate-service')
const { createSyncService } = require('../sync/service')
const sandboxSetup = require('../agent/sandbox/setup')

function networkInterfaces() {
  const out = []
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const e of entries || []) {
      if (e.family !== 'IPv4' || e.internal || !e.address || e.address.startsWith('169.254.'))
        continue
      if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(e.address)) continue
      out.push({
        name,
        address: e.address,
        netmask: e.netmask,
        mac: e.mac,
        virtual: /vpn|virtual|vmware|hyper-v|loopback|tap|tun/i.test(name)
      })
    }
  }
  return out
}
function currentNetworkProfile() {
  if (process.platform !== 'win32') return null
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        '(Get-NetConnectionProfile | Select-Object -First 1 -ExpandProperty NetworkCategory)'
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true }
    )
    return out.trim() || null
  } catch {
    return null
  }
}
function cleanError(reply, error) {
  const e = error || remoteError('INTERNAL_ERROR', '服务内部错误', 500)
  return reply.code(e.status || 500).send({
    error: {
      code: e.code || 'INTERNAL_ERROR',
      message: e.status ? e.message : '服务内部错误',
      retryable: !!e.retryable
    }
  })
}
class RemoteControlManager {
  constructor({ db, userData, notify = () => {}, mobileRoot = null }) {
    this.db = db
    this.userData = userData
    this.notify = notify
    this.mobileRoot = mobileRoot
    this.app = null
    this.wss = null
    this.clients = new Set()
    this.unsubscribe = null
    this.auth = new RemoteAuthService({ db, notify: () => this.changed() })
    this.events = new RemoteEventStore({ db })
    this.events.authService = this.auth
    globalThis.__miniagentRemoteEvents = this.events
    this.router = new RemoteCommandRouter({ db, auth: this.auth, events: this.events })
    this.sync = createSyncService({
      db,
      authService: this.auth,
      // 同步写入画布后要通知渲染层重载；不接这条线的话远端改动不会出现在界面里。
      // 只走 IPC 广播，不要顺带调 this.changed()——那是"远程状态变了"的推送，语义不同。
      notify: (channel, payload) => {
        try {
          require('../notify').broadcast(channel, payload)
        } catch {
          // 主窗口还没就绪时广播失败不该影响同步本身
        }
      }
    })
    this.state = {
      status: 'stopped',
      host: null,
      port: 37651,
      transport: 'tls',
      error: null,
      fingerprint: null,
      networkProfile: null,
      firewallHint: null
    }
    this.rate = new Map()
    this.lastTicket = null
  }
  changed() {
    this.notify({
      ...this.state,
      devices: this.auth.listDevices(),
      pairings: this.auth.listPairings()
    })
  }
  // D7（阶段 2/3）：远程端只读展示命令沙箱状态；控制开关仍只在桌面设置页。
  sandboxStatus() {
    const mode = String(repos.getSetting(this.db, 'agentCommandSandbox') || 'off')
    const net =
      mode === 'on' ? String(repos.getSetting(this.db, 'agentCommandSandboxNet') || 'off') : 'off'
    let installed = false
    try {
      installed = !!sandboxSetup.status().installed
    } catch {
      installed = false
    }
    return { mode: mode === 'on' ? 'on' : 'off', installed, net: net === 'on' }
  }
  getState() {
    return {
      ...this.state,
      networkInterfaces: networkInterfaces(),
      devices: this.auth.listDevices(),
      pairings: this.auth.listPairings(),
      connectionCount: this.clients.size,
      eventEpoch: this.events.epoch(),
      sync: this.sync.status({ deviceId: 'local', role: 'operator' })
    }
  }
  async qrCode() {
    if (this.state.status !== 'ready') return null
    // 每次展示都刷新一次性短票，避免过期二维码长期停留在桌面
    if (this.lastTicket) this.auth.cancelTicket(this.lastTicket.ticketId)
    this.lastTicket = this.auth.createTicket(this.state.host)
    const base = `${this.state.transport === 'tls' ? 'https' : 'http'}://${this.state.host}:${this.state.port}/pair#ticket=${this.lastTicket.ticket}`
    return {
      url: base,
      dataUrl: await QRCode.toDataURL(base, { width: 320, margin: 2 }),
      expiresAt: this.lastTicket.expiresAt,
      fingerprint: this.state.fingerprint
    }
  }
  rateLimit(ip, limit = 30, scope = 'api') {
    const now = Date.now()
    const key = `${scope}:${ip}`
    const bucket = this.rate.get(key) || []
    const recent = bucket.filter((t) => now - t < 60000)
    if (recent.length >= limit)
      throw remoteError('RATE_LIMITED', '请求过于频繁，请稍后重试', 429, true)
    recent.push(now)
    this.rate.set(key, recent)
  }
  async start({ host, port = 37651, transport = 'tls', allowPlain = false } = {}) {
    try {
      return await this._start({ host, port, transport, allowPlain })
    } catch (e) {
      // 启动失败必须回滚监听/socket，不留下半启动状态
      try {
        await this.stop()
      } catch {
        /* ignore */
      }
      this.state = { ...this.state, status: 'stopped', error: String(e.message || e).slice(0, 300) }
      throw e
    }
  }
  async _start({ host, port = 37651, transport = 'tls', allowPlain = false } = {}) {
    if (this.app) await this.stop()
    const nic =
      networkInterfaces().find((n) => n.address === host) ||
      networkInterfaces().filter((n) => !n.virtual)[0]
    if (!nic && host !== '127.0.0.1')
      throw new Error('未找到可用的局域网 IPv4 网卡，请检查网络连接')
    const bindHost = host || (nic && nic.address)
    if (!bindHost) throw new Error('未选择监听地址')
    if (transport !== 'tls' && !allowPlain)
      throw new Error('明文模式必须在桌面端明确确认风险后开启')
    if (transport !== 'tls' && transport !== 'restricted_plain') throw new Error('不支持的传输模式')
    // 2026-11-27 放开公共网络：Windows 网络配置文件（专用/公用/域）只记录展示、不再
    // 阻断监听；安全边界仍由 TLS、一次性配对、设备角色与逐次确认机制承担。
    let networkProfile = null
    if (process.platform === 'win32' && bindHost !== '127.0.0.1') {
      networkProfile = currentNetworkProfile()
    }
    let https = null
    let fingerprint = null
    if (transport === 'tls') {
      const cert = await certificates.ensureCertificate({ dataDir: this.userData, ip: bindHost })
      https = { key: cert.key, cert: cert.cert }
      fingerprint = cert.fingerprint
    }
    const app = Fastify({
      https,
      logger: false,
      bodyLimit: 65536,
      routerOptions: { maxParamLength: 160 },
      requestTimeout: 15000
    })
    this.app = app
    await app.register(fastifyCookie)
    app.addHook('onRequest', async (req, reply) => {
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Referrer-Policy', 'no-referrer')
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' wss: ws:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
      )
      if (!req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-cache')
      const expected = `${bindHost}:${app.server.address()?.port || port}`
      if (req.headers.host !== expected) throw remoteError('INVALID_HOST', '访问地址无效', 421)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const origin = req.headers.origin
        const expectedOrigin = `${transport === 'tls' ? 'https' : 'http'}://${expected}`
        if (origin && origin !== expectedOrigin) throw remoteError('FORBIDDEN', '请求来源无效', 403)
      }
    })
    app.setErrorHandler((e, _req, reply) => {
      cleanError(reply, e)
    })
    app.addHook('preHandler', async (req) => {
      if (req.url.startsWith('/api/v1/')) {
        const authRoute = req.url.includes('/pair/') || req.url.includes('/auth/session')
        this.rateLimit(req.ip, authRoute ? 10 : 120, authRoute ? 'auth' : 'api')
        if (
          req.url !== '/api/v1/auth/status' &&
          !req.url.startsWith('/api/v1/pair/') &&
          req.url !== '/api/v1/auth/session'
        ) {
          req.remoteAuth = this.auth.authenticate(req.cookies.miniagent_remote, true)
          if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
            const header = req.headers['x-csrf-token']
            const supplied = typeof header === 'string' ? header : ''
            if (!secretEqual(tokenHash(supplied, 'csrf'), req.remoteAuth.csrfHash))
              throw remoteError('CSRF_INVALID', '请求校验失败', 403)
          }
        }
      }
    })
    const ticketOf = (req) => req.headers['x-pair-ticket'] || (req.body && req.body.ticket) || ''
    app.post('/api/v1/pair/requests', async (req) =>
      this.auth.requestPair(ticketOf(req), req.body && req.body.name, req.ip)
    )
    app.post('/api/v1/auth/session', async (req, reply) => {
      const r = this.auth.createSession(
        req.body && req.body.deviceId,
        req.body && req.body.deviceSecret
      )
      reply.setCookie('miniagent_remote', r.session, {
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
        secure: transport === 'tls'
      })
      return { authenticated: true, role: r.device.role, csrf: r.csrf }
    })
    app.post('/api/v1/auth/logout', async (req, reply) => {
      const auth = req.remoteAuth
      this.db
        .prepare('UPDATE remote_sessions SET revoked_at=? WHERE session_hash=?')
        .run(Date.now(), auth.sessionHash)
      reply.clearCookie('miniagent_remote', { path: '/' })
      return { ok: true }
    })
    app.get('/api/v1/auth/status', async (req) => {
      try {
        const a = this.auth.authenticate(req.cookies.miniagent_remote, true)
        return {
          authenticated: true,
          role: a.role,
          authVersion: a.authVersion,
          epoch: this.events.epoch(),
          transport
        }
      } catch {
        return { authenticated: false, epoch: this.events.epoch(), transport }
      }
    })
    app.get('/api/v1/bootstrap', async (req) => ({
      ...this.events.snapshot(req.remoteAuth),
      sandbox: this.sandboxStatus()
    }))
    app.get('/api/v1/conversations', async (req) => this.auth.listConversations(req.remoteAuth))
    app.post('/api/v1/conversations', async (req) =>
      this.router.execute(
        req.remoteAuth,
        {
          v: 1,
          id: crypto.randomUUID(),
          kind: 'command',
          type: 'conversation.create',
          request_id: crypto.randomUUID(),
          payload: req.body || {}
        },
        transport
      )
    )
    app.get('/api/v1/conversations/:id/messages', async (req) =>
      this.events.messages(req.remoteAuth, req.params.id)
    )
    app.get('/api/v1/messages/search', async (req) =>
      repos.searchMessages(this.db, {
        query: req.query.q,
        cursor: req.query.cursor,
        limit: req.query.limit
      })
    )
    app.get('/api/v1/sync/status', async (req) => this.sync.status(req.remoteAuth))
    app.get('/api/v1/sync/changes', async (req) =>
      this.sync.pull(req.remoteAuth, {
        after: Number(req.query.after) || 0,
        limit: Number(req.query.limit) || 100
      })
    )
    app.post('/api/v1/sync/lease', async (req) =>
      this.sync.acquireLease(req.remoteAuth, req.body || {})
    )
    app.post('/api/v1/sync/push', async (req) => this.sync.push(req.remoteAuth, req.body || {}))
    app.get('/api/v1/sync/conflicts', async (req) => this.sync.listConflicts(req.remoteAuth))
    app.post('/api/v1/sync/conflicts/:id/resolve', async (req) =>
      this.sync.resolveConflict(req.remoteAuth, {
        id: req.params.id,
        resolution: req.body?.resolution
      })
    )
    app.get('/api/v1/runs', async (req) => this.events.runs(req.remoteAuth))
    app.get('/api/v1/runs/:id/result', async (req) => {
      const run = repos.getRun(this.db, req.params.id)
      if (!run) throw remoteError('NOT_FOUND', '任务不存在', 404)
      this.auth.requireGrant(req.remoteAuth, run.conversationId)
      return require('../agent').getRunResult(run.id)
    })
    app.get('/api/v1/runs/:id/calls', async (req) =>
      this.events.calls(req.remoteAuth, req.params.id)
    )
    app.get('/api/v1/approvals', async (req) => {
      if (req.remoteAuth.role !== 'approver') throw remoteError('FORBIDDEN', '无审批权限', 403)
      return this.events.approvals(req.remoteAuth)
    })
    app.get('/api/v1/devices/me', async (req) => req.remoteAuth.device)
    app.get('/api/v1/events', async (req) =>
      this.events.since(req.remoteAuth, req.query.after, req.query.epoch)
    )
    // 生产 HTML 引用 ../../assets/，开发/测试环境也必须用构建产物，不能用 src 源码目录。
    // Electron 开发进程同样有 resourcesPath，但那里没有 app.asar；因此按真实存在性择优。
    const rootCandidates = [
      this.mobileRoot,
      process.resourcesPath
        ? path.join(
            process.resourcesPath,
            'app.asar',
            'out',
            'renderer',
            'entries',
            'remote-mobile'
          )
        : null,
      path.join(__dirname, '../../renderer/entries/remote-mobile'),
      path.join(__dirname, '../../../out/renderer/entries/remote-mobile'),
      path.resolve(process.cwd(), 'out/renderer/entries/remote-mobile')
    ].filter(Boolean)
    const root = rootCandidates.find(
      (candidate) => fs.existsSync(candidate) && fs.existsSync(path.join(candidate, 'index.html'))
    )
    const hasMobile = Boolean(root)
    const assetsRoot = hasMobile
      ? fs.existsSync(path.join(root, '../../assets'))
        ? path.join(root, '../../assets')
        : path.join(root, 'assets')
      : null
    if (hasMobile) {
      // electron-vite 多入口 HTML 用 ../../assets/<name> 引用共享资源，浏览器会规范化成 /assets/<name>。
      // 在 static 插件之前显式注册 /assets/*，避免被 SPA fallback 或路径遍历拦截。
      if (fs.existsSync(assetsRoot)) {
        await app.register(fastifyStatic, {
          root: assetsRoot,
          prefix: '/assets/',
          decorateReply: false,
          index: false
        })
      }
      await app.register(fastifyStatic, {
        root,
        prefix: '/',
        index: ['index.html'],
        dotfiles: 'deny',
        cacheControl: false
      })
      app.setNotFoundHandler((req, reply) => {
        if (req.url.startsWith('/api/'))
          return cleanError(reply, remoteError('NOT_FOUND', '接口不存在', 404))
        if (req.method !== 'GET')
          return cleanError(reply, remoteError('NOT_FOUND', '资源不存在', 404))
        // 仅 SPA 路由回退，未知资源路径不得返回 index.html 造成任意文件探测
        const pathname = req.url.split('?')[0]
        if (
          pathname === '/' ||
          pathname === '/pair' ||
          pathname === '/chat' ||
          pathname === '/index.html'
        )
          return reply.sendFile('index.html')
        return cleanError(reply, remoteError('NOT_FOUND', '资源不存在', 404))
      })
    } else {
      app.get('/', async () => ({ name: 'Mini Agent Remote', status: 'mobile_not_built' }))
    }
    await app.listen({ host: bindHost, port: Number(port) })
    // 公共网络开放后尽力配置防火墙入站规则（需管理员；失败不阻断启动，面板提示）。
    let firewallHint = null
    if (process.platform === 'win32') {
      try {
        RemoteControlManager.ensureWindowsFirewall(app.server.address().port)
      } catch (e) {
        firewallHint = `未能自动配置防火墙入站规则：${String(e.message || e).slice(0, 140)}。手机连不上时请以管理员身份运行一次，或在 Windows 防火墙手动放行该端口（含公用网络）。`
      }
    }
    this.state = {
      status: 'ready',
      host: bindHost,
      port: app.server.address().port,
      transport,
      error: null,
      fingerprint,
      networkProfile,
      firewallHint
    }
    this.setupWebSocket(app)
    this.unsubscribe = this.events.subscribe((e) => this.broadcastEvent(e))
    this.changed()
    return this.getState()
  }
  setupWebSocket(app) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false })
    app.server.on('upgrade', (req, socket, head) => {
      try {
        const expected = `${this.state.host}:${this.state.port}`
        const origin = `${this.state.transport === 'tls' ? 'https' : 'http'}://${expected}`
        if (req.url !== '/ws' || req.headers.host !== expected || req.headers.origin !== origin)
          throw new Error('forbidden')
        const cookies = Object.fromEntries(
          String(req.headers.cookie || '')
            .split(';')
            .map((p) => p.trim())
            .filter(Boolean)
            .map((p) => {
              const i = p.indexOf('=')
              return i < 0 ? [p, ''] : [p.slice(0, i), decodeURIComponent(p.slice(i + 1))]
            })
        )
        const auth = this.auth.authenticate(cookies.miniagent_remote, true)
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          ws.remoteAuth = auth
          this.wss.emit('connection', ws, req)
        })
      } catch (e) {
        if (process.env.MINIAGENT_REMOTE_DEBUG)
          console.error(
            'WS_UPGRADE_REJECT',
            req.url,
            req.headers.host,
            req.headers.origin,
            e.message
          )
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
      }
    })
    this.wss.on('connection', (ws) => {
      if (
        this.clients.size >= 12 ||
        [...this.clients].filter((c) => c.remoteAuth.deviceId === ws.remoteAuth.deviceId).length >=
          3
      ) {
        ws.close(4408, 'connection limit')
        return
      }
      ws.isAlive = true
      ws.sentBytes = 0
      this.clients.add(ws)
      ws.on('pong', () => {
        ws.isAlive = true
      })
      ws.on('message', async (data, binary) => {
        try {
          if (binary || data.length > 65536) throw remoteError('PAYLOAD_TOO_LARGE', '消息过大', 413)
          const auth = this.auth.authenticate(ws.remoteAuth.sessionToken, true)
          ws.remoteAuth = auth
          const command = parseEnvelope(JSON.parse(data.toString('utf8')))
          if (command.type === 'device.heartbeat') {
            ws.isAlive = true
            ws.send(
              JSON.stringify({ type: 'device.heartbeat', payload: { serverTime: Date.now() } })
            )
            return
          }
          const result = await this.router.execute(auth, command, this.state.transport)
          this.send(ws, {
            v: 1,
            id: crypto.randomUUID(),
            kind: 'command.ack',
            type: 'command.ack',
            request_id: command.request_id,
            payload: result,
            sent_at: Date.now()
          })
        } catch (e) {
          let requestId = null
          try {
            requestId = JSON.parse(data.toString()).request_id
          } catch {
            /* ignore */
          }
          this.send(ws, {
            v: 1,
            id: crypto.randomUUID(),
            kind: 'error',
            type: 'protocol.error',
            request_id: requestId,
            error: {
              code: e.code || 'INVALID_MESSAGE',
              message: e.status ? e.message : '消息处理失败',
              retryable: !!e.retryable
            }
          })
          if (['SESSION_EXPIRED', 'DEVICE_REVOKED'].includes(e.code))
            ws.close(4401, 'authentication expired')
        }
      })
      ws.on('close', () => this.clients.delete(ws))
      ws.on('error', () => this.clients.delete(ws))
    })
    this.heartbeat = setInterval(() => {
      for (const ws of this.clients) {
        if (!ws.isAlive) {
          ws.terminate()
          continue
        }
        ws.isAlive = false
        ws.ping()
      }
    }, 20000)
    if (this.heartbeat.unref) this.heartbeat.unref()
  }
  send(ws, data) {
    if (ws.readyState !== WebSocket.OPEN) return
    if (ws.bufferedAmount > 2097152) {
      ws.close(4413, 'backpressure')
      return
    }
    ws.send(JSON.stringify(data))
  }
  broadcastEvent(event) {
    for (const ws of this.clients) {
      try {
        const auth = this.auth.authenticate(ws.remoteAuth.sessionToken)
        if (this.events.sendable(auth, event)) this.send(ws, event)
      } catch {
        ws.close(4401, 'authentication expired')
      }
    }
  }
  revokeDevice(id) {
    this.auth.revoke(id)
    for (const ws of this.clients)
      if (ws.remoteAuth.deviceId === id) ws.close(4403, 'device revoked')
  }
  updateDevice(id, patch) {
    this.auth.updateDevice(id, patch)
    for (const ws of this.clients)
      if (ws.remoteAuth.deviceId === id) ws.close(4403, 'permissions changed')
  }
  auditList() {
    return this.db.prepare('SELECT * FROM remote_audit_logs ORDER BY audit_id DESC LIMIT 200').all()
  }
  exportCertificate() {
    return certificates.exportCa({ dataDir: this.userData })
  }
  async stop() {
    this.state.status = 'draining'
    if (this.unsubscribe) this.unsubscribe()
    this.unsubscribe = null
    clearInterval(this.heartbeat)
    for (const ws of this.clients) ws.close(1001, 'service stopping')
    this.clients.clear()
    if (this.wss) {
      try {
        await new Promise((resolve) => this.wss.close(resolve))
      } catch {
        /* ignore */
      }
    }
    this.wss = null
    if (this.app) {
      try {
        await this.app.close()
      } catch {
        /* ignore */
      }
    }
    this.app = null
    this.db
      .prepare('UPDATE remote_sessions SET revoked_at=? WHERE revoked_at IS NULL')
      .run(Date.now())
    this.db
      .prepare("UPDATE remote_pairing_tickets SET status='cancelled' WHERE status='issued'")
      .run()
    this.lastTicket = null
    this.state.status = 'stopped'
    this.changed()
  }
  static ensureWindowsFirewall(port) {
    if (process.platform !== 'win32') return { supported: false }
    const exe = path.resolve(process.execPath)
    const rule = 'Mini Agent Remote Control'
    // 幂等：先删同名旧规则（无规则时报错，忽略），再新增。
    try {
      execFileSync('netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=${rule}`], {
        timeout: 8000,
        windowsHide: true
      })
    } catch {
      /* 无旧规则时忽略 */
    }
    // profile=any 覆盖专用/公用/域三类网络配置文件（2026-11-27 放开公共网络）；
    // remoteip=localsubnet 仍限制在同一子网，避免暴露到任意来源。
    execFileSync(
      'netsh',
      [
        'advfirewall',
        'firewall',
        'add',
        'rule',
        `name=${rule}`,
        'dir=in',
        'action=allow',
        'protocol=TCP',
        `localport=${port}`,
        'profile=any',
        'remoteip=localsubnet',
        `program=${exe}`
      ],
      { timeout: 8000, windowsHide: true }
    )
    return { supported: true, rule, port }
  }
}
module.exports = { RemoteControlManager, networkInterfaces }
