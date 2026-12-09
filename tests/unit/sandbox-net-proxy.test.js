// 联网白名单代理（待办 E3）：域名匹配、HTTP 转发、CONNECT 隧道与拒绝路径。
import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const proxyModule = require('../../electron/main/agent/sandbox/net-proxy')

const { parseAllowlist, hostAllowed, parseAuthority, createNetProxy } = proxyModule

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  )
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

function httpGet(port, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: url,
        headers: { ...headers, host: new URL(url).host }
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode, body }))
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function connectTunnel(port, authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('CONNECT 超时')), 5000)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      if (!buffer.includes('\r\n\r\n')) return
      clearTimeout(timer)
      const head = buffer.slice(0, buffer.indexOf('\r\n\r\n'))
      resolve({ status: Number((head.match(/^HTTP\/1\.1\s+(\d+)/) || [])[1]), head, socket })
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

let upstream
let echo
let proxy

afterEach(async () => {
  if (proxy) await proxy.stop()
  proxy = null
  if (upstream) await close(upstream)
  upstream = null
  if (echo) await close(echo)
  echo = null
})

describe('白名单解析与匹配', () => {
  it('支持换行/逗号、注释、裸域名与通配子域，去重后保序', () => {
    const list = parseAllowlist(
      '# 注释\nGitHub.com\n*.github.com, api.github.com;\n\nhttps://registry.npmjs.org/foo\n'
    )
    expect(list).toEqual(['github.com', '*.github.com', 'api.github.com', 'registry.npmjs.org'])
  })

  it('裸域名只匹配自身，通配项匹配子域但不匹配裸域', () => {
    const list = parseAllowlist('example.com\n*.example.org')
    expect(hostAllowed('example.com', list)).toBe(true)
    expect(hostAllowed('api.example.com', list)).toBe(false)
    expect(hostAllowed('api.example.org', list)).toBe(true)
    expect(hostAllowed('example.org', list)).toBe(false)
    expect(hostAllowed('evil-example.org', list)).toBe(false)
  })

  it('空字符串表示不允许任何域名；null 取默认白名单', () => {
    expect(parseAllowlist('')).toEqual([])
    expect(parseAllowlist(null).length).toBeGreaterThan(0)
  })

  it('解析 CONNECT authority（含默认端口与 IPv6 括号）', () => {
    expect(parseAuthority('example.com:443')).toEqual({ host: 'example.com', port: 443 })
    expect(parseAuthority('example.com')).toEqual({ host: 'example.com', port: 443 })
    expect(parseAuthority('[::1]:8443')).toEqual({ host: '::1', port: 8443 })
    expect(parseAuthority('example.com:0')).toBeNull()
    expect(parseAuthority('example.com:abc')).toBeNull()
  })
})

describe('代理服务器', () => {
  it('放行白名单内的明文 HTTP，并原样回传响应', async () => {
    upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`upstream:${req.url}:${req.headers['proxy-authorization'] || 'none'}`)
    })
    const upstreamPort = await listen(upstream)
    proxy = createNetProxy({ port: 0, allowlist: ['127.0.0.1'] })
    const status = await proxy.start()
    const result = await httpGet(status.port, `http://127.0.0.1:${upstreamPort}/hello?a=1`)
    expect(result).toEqual({ status: 200, body: 'upstream:/hello?a=1:none' })
  })

  it('拒绝白名单外的明文 HTTP，不触达上游', async () => {
    let touched = false
    upstream = http.createServer((req, res) => {
      touched = true
      res.end('should not reach')
    })
    await listen(upstream)
    proxy = createNetProxy({ port: 0, allowlist: [] })
    const status = await proxy.start()
    const result = await httpGet(status.port, 'http://example.com/')
    expect(result.status).toBe(403)
    expect(result.body).toContain('不在沙箱联网白名单')
    expect(touched).toBe(false)
  })

  it('CONNECT 隧道放行白名单域名，双向数据可通', async () => {
    echo = net.createServer((socket) => socket.pipe(socket))
    const echoPort = await listen(echo)
    proxy = createNetProxy({ port: 0, allowlist: ['127.0.0.1'] })
    const status = await proxy.start()
    const tunnel = await connectTunnel(status.port, `127.0.0.1:${echoPort}`)
    expect(tunnel.status).toBe(200)
    const reply = new Promise((resolve) =>
      tunnel.socket.once('data', (chunk) => resolve(String(chunk)))
    )
    tunnel.socket.write('ping')
    expect(await reply).toBe('ping')
    tunnel.socket.destroy()
  })

  it('CONNECT 拒绝白名单外域名', async () => {
    proxy = createNetProxy({ port: 0, allowlist: ['github.com'] })
    const status = await proxy.start()
    const tunnel = await connectTunnel(status.port, 'example.com:443')
    expect(tunnel.status).toBe(403)
    tunnel.socket.destroy()
  })

  it('配置 token 后必须携带代理认证：无认证 407，Basic 认证放行', async () => {
    upstream = http.createServer((req, res) => res.end('ok'))
    const upstreamPort = await listen(upstream)
    proxy = createNetProxy({ port: 0, allowlist: ['127.0.0.1'], token: 'secret-token' })
    const status = await proxy.start()
    expect(status.authUrl).toContain('miniagent:secret-token@')
    const denied = await httpGet(status.port, `http://127.0.0.1:${upstreamPort}/`)
    expect(denied.status).toBe(407)
    const basic = Buffer.from('miniagent:secret-token').toString('base64')
    const allowed = await httpGet(status.port, `http://127.0.0.1:${upstreamPort}/`, {
      'proxy-authorization': `Basic ${basic}`
    })
    expect(allowed).toEqual({ status: 200, body: 'ok' })
  })

  it('allowlist 可在运行中更新，blocked 事件带域名', async () => {
    const events = []
    proxy = createNetProxy({ port: 0, allowlist: [], onEvent: (e) => events.push(e) })
    const status = await proxy.start()
    const denied = await httpGet(status.port, 'http://example.com/')
    expect(denied.status).toBe(403)
    expect(events.some((e) => e.type === 'blocked' && e.host === 'example.com')).toBe(true)
    proxy.setAllowlist(['example.com', '127.0.0.1'])
    expect(proxy.status().allowlist).toEqual(['example.com', '127.0.0.1'])
    const allowed = await httpGet(status.port, 'http://127.0.0.1:9/').catch((e) => ({ error: e }))
    // 没有真实上游，允许后会是 502，而不是 403
    expect(allowed.status).toBe(502)
  })
})
