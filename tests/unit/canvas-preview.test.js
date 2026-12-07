import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const preview = require('../../electron/main/preview')

const dirs = []
function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-preview-'))
  dirs.push(dir)
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), body)
  }
  return dir
}

afterEach(async () => {
  // 子进程退出到文件句柄释放有时间差；重试几次后强制删除。
  for (const dir of dirs.splice(0)) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }
  }
})

describe('预览服务：脚本与包管理器探测', () => {
  it('优先 dev，其次 start/serve/preview', () => {
    const dir = project({
      'package.json': JSON.stringify({
        scripts: { build: 'vite build', start: 'vite preview', dev: 'vite' }
      })
    })
    expect(preview.detectScript(dir)).toMatchObject({ ok: true, script: 'dev' })
  })

  it('没有 dev 时回落到 start', () => {
    const dir = project({
      'package.json': JSON.stringify({ scripts: { build: 'tsc', start: 'node server.js' } })
    })
    expect(preview.detectScript(dir)).toMatchObject({ ok: true, script: 'start' })
  })

  it('没有可用脚本或没有 package.json 时给出原因', () => {
    const noScript = project({ 'package.json': JSON.stringify({ scripts: { build: 'tsc' } }) })
    const missing = project({})
    expect(preview.detectScript(noScript)).toMatchObject({ ok: false })
    expect(preview.detectScript(missing).reason).toContain('package.json')
    expect(preview.detectScript(noScript).reason).toContain('dev')
  })

  it('按锁文件判断包管理器', () => {
    expect(preview.detectManager(project({ 'pnpm-lock.yaml': '' }))).toBe('pnpm')
    expect(preview.detectManager(project({ 'yarn.lock': '' }))).toBe('yarn')
    expect(preview.detectManager(project({ 'bun.lockb': '' }))).toBe('bun')
    expect(preview.detectManager(project({ 'package-lock.json': '{}' }))).toBe('npm')
  })

  it('拒绝非法 package.json', () => {
    const dir = project({ 'package.json': '{ not json' })
    expect(preview.detectScript(dir)).toMatchObject({ ok: false })
    expect(preview.detectScript(dir).reason).toContain('package.json')
  })
})

describe('预览服务：端口与就绪探针', () => {
  it('指定端口空闲就沿用，占用时换一个', async () => {
    const net = require('node:net')
    const held = net.createServer()
    await new Promise((resolve) => held.listen(0, '127.0.0.1', resolve))
    const busy = held.address().port
    const chosen = await preview.freePort(busy)
    expect(chosen).not.toBe(busy)
    expect(chosen).toBeGreaterThan(0)
    await new Promise((resolve) => held.close(resolve))
  })

  it('端口没有监听时探针为 false，也没有超长等待', async () => {
    const net = require('node:net')
    const probeServer = net.createServer()
    await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve))
    const free = probeServer.address().port
    await new Promise((resolve) => probeServer.close(resolve))
    const started = Date.now()
    expect(await preview.probe(free)).toBe(false)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('就绪判定要求连续稳定，而不只是一次响应', async () => {
    const http = require('node:http')
    const server = http.createServer((_req, res) => {
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const controller = new AbortController()
    expect(await preview.waitReady(port, { signal: controller.signal, timeoutMs: 5000 })).toBe(true)
    // 立刻中止时不再等待
    controller.abort()
    expect(await preview.waitReady(port, { signal: controller.signal, timeoutMs: 5000 })).toBe(
      false
    )
    await new Promise((resolve) => server.close(resolve))
  })
})

describe('预览服务：状态机', () => {
  it('未启动的项目状态为 stopped', () => {
    const service = preview.createPreviewService()
    expect(service.state('nope')).toMatchObject({ state: 'stopped', port: null, url: null })
  })

  it('缺少项目目录时直接失败且不 spawn', async () => {
    const service = preview.createPreviewService()
    const result = await service.start('p1', {
      dir: path.join(os.tmpdir(), 'definitely-missing-dir')
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('项目目录不存在')
  })

  it('没有 dev 脚本时不启动进程，状态为 failed', async () => {
    const dir = project({ 'package.json': JSON.stringify({ scripts: { build: 'tsc' } }) })
    const service = preview.createPreviewService()
    const result = await service.start('p2', { dir })
    expect(result.ok).toBe(false)
    expect(service.state('p2').state).toBe('failed')
    await service.dispose()
  })

  it('启动并停止一个真实的本地服务', async () => {
    const dir = project({
      'package.json': JSON.stringify({ scripts: { dev: 'node server.js' } }),
      'server.js': `const http=require('http');const port=Number(process.env.PORT);http.createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(port,'127.0.0.1')`
    })
    const service = preview.createPreviewService()
    const started = await service.start('p3', { dir })
    expect(started.ok).toBe(true)
    expect(started.state).toBe('running')
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
    expect(await preview.probe(started.port)).toBe(true)

    const stopped = await service.stop('p3')
    expect(stopped.ok).toBe(true)
    expect(service.state('p3').state).toBe('stopped')
    // 端口释放需要一点时间
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(await preview.probe(started.port)).toBe(false)
    await service.dispose()
  }, 60000)

  it('重复启动返回同一实例而不是再开一个进程', async () => {
    const dir = project({
      'package.json': JSON.stringify({ scripts: { dev: 'node server.js' } }),
      'server.js': `const http=require('http');http.createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(Number(process.env.PORT),'127.0.0.1')`
    })
    const service = preview.createPreviewService()
    const first = await service.start('p4', { dir })
    expect(first.ok).toBe(true)
    const second = await service.start('p4', { dir })
    expect(second.ok).toBe(true)
    expect(second.pid).toBe(first.pid)
    await service.dispose()
  }, 60000)

  it('停止后端口真的释放，不会留下挂着连接的孙进程', async () => {
    const dir = project({
      'package.json': JSON.stringify({ scripts: { dev: 'node server.js' } }),
      'server.js': `const http=require('http');http.createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(Number(process.env.PORT),'127.0.0.1')`
    })
    const service = preview.createPreviewService()
    const started = await service.start('p5', { dir })
    expect(started.ok).toBe(true)
    // 起了监听者
    const pidBefore = preview.listenerPid(started.port)
    expect(pidBefore).toBeGreaterThan(0)

    await service.stop('p5')
    // 给系统一点时间回收 socket
    let free = false
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (!preview.listenerPid(started.port)) {
        free = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    expect(free).toBe(true)
    await service.dispose()
  }, 60000)

  it('listenerPid 对非法端口返回 null，不抛错', () => {
    expect(preview.listenerPid(0)).toBe(null)
    expect(preview.listenerPid(-1)).toBe(null)
    expect(preview.listenerPid('x')).toBe(null)
  })
})
