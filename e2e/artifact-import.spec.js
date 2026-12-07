import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let server
let baseUrl
let requests

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>导入验收</title>
<style>body{margin:0;font:16px system-ui}h1{padding:24px;color:#0f172a}</style>
<script>window.__RAN__ = true; document.title = '脚本跑过了'</script>
</head>
<body>
  <h1 id="hero">导入的页面</h1>
  <button onclick="this.textContent='clicked'">按钮</button>
  <img src="/pixel.png" alt="">
</body></html>`

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)

beforeEach(async () => {
  requests = []
  // 真实 HTTP 服务：导入必须能在真机上抓到页面，不能用假的
  server = http.createServer((req, res) => {
    requests.push(req.url)
    if (req.url === '/pixel.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(PNG_1PX)
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(PAGE)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}/`

  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-import-e2e-'))
  // 建一个项目：画布与工件都按项目隔离
  await page.evaluate(
    (dir) => window.api.projects.create({ name: '导入验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
  await new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(projectDir, { recursive: true, force: true })
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
})

async function openCanvas() {
  await page.getByTestId('nav-chat').click()
  const panel = page.getByTestId('chat-browser-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.getByTestId('chat-browser-panel-toggle').click()
  }
  await panel.waitFor({ timeout: 10000 })
  const standalone = page.getByTestId('browser-quick-standalone')
  if (await standalone.isVisible().catch(() => false)) await standalone.click()
  await page.getByTestId('browser-view').waitFor({ timeout: 10000 })
  await page.getByTestId('browser-quick-canvas').click()
  await page.getByTestId('design-canvas').waitFor({ timeout: 15000 })
  await page.getByTestId('design-canvas-project').waitFor()
}

describe('从项目导入页面', () => {
  it('抓真实页面并转成静态草图：脚本被剥离，内容保留', async () => {
    const result = await page.evaluate(
      async (url) => window.api.artifact.importPage({ url, title: '导入的页面' }),
      baseUrl
    )
    expect(result.ok).toBe(true)
    expect(result.artifact.title).toBe('导入的页面')
    expect(result.warnings.join('')).toContain('剥离')

    // 服务确实被访问过
    expect(requests.length).toBeGreaterThan(0)

    // 落地的是静态草图：没有脚本，但结构与样式在
    const read = await page.evaluate(async (id) => window.api.artifact.read(id), result.artifact.id)
    expect(read.ok).toBe(true)
    expect(read.artifact.html).not.toContain('<script')
    expect(read.artifact.html).not.toContain('__RAN__')
    expect(read.artifact.html).toContain('导入的页面')
    expect(read.artifact.html).toContain('system-ui')
    // 内联事件也被剥掉
    expect(read.artifact.html).not.toMatch(/onclick=/i)
  }, 120000)

  it('抓到的页面能过净化并渲染（render 返回内联后的 HTML）', async () => {
    const result = await page.evaluate(
      async (url) => window.api.artifact.importPage({ url }),
      baseUrl
    )
    expect(result.ok).toBe(true)
    // 不指定标题时用 hostname
    expect(result.artifact.title).toContain('127.0.0.1')

    const rendered = await page.evaluate(
      async (id) => window.api.artifact.render(id),
      result.artifact.id
    )
    expect(rendered.ok).toBe(true)
    expect(rendered.payload.html).toContain('导入的页面')
  }, 120000)

  it('拒绝外网地址与非 http 协议', async () => {
    const external = await page.evaluate(async () =>
      window.api.artifact.importPage({ url: 'https://example.com/' })
    )
    expect(external.ok).toBe(false)
    expect(external.reason).toContain('本机')

    const fileUrl = await page.evaluate(async () =>
      window.api.artifact.importPage({ url: 'file:///C:/Windows/win.ini' })
    )
    expect(fileUrl.ok).toBe(false)
  }, 90000)

  it('dev server 没起来时给出可读失败，而不是一直转圈', async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
    const result = await page.evaluate(
      async (url) => window.api.artifact.importPage({ url }),
      baseUrl
    )
    expect(result.ok).toBe(false)
    expect(result.reason.length).toBeGreaterThan(4)
  }, 120000)

  it('界面入口：导入后草图出现在画布上', async () => {
    await openCanvas()
    // 打桩 prompt，让它返回本机地址
    await page.evaluate((url) => {
      window.prompt = () => url
    }, baseUrl)
    await page.getByTestId('design-canvas-import').click()

    await page.locator('[data-testid="design-canvas-artifact"]').first().waitFor({ timeout: 30000 })
    const srcdoc = await page
      .locator('[data-testid^="design-canvas-artifact-frame-"]')
      .first()
      .getAttribute('srcdoc')
    expect(srcdoc).toContain('导入的页面')
  }, 150000)
})
