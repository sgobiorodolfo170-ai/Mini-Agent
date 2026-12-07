import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

const SERVER_JS = `const http = require('http')
const port = Number(process.env.PORT)
const page = '<!doctype html><html><head><meta charset="utf-8"><title>本地预览</title></head>' +
  '<body style="margin:0;background:#123;color:#fff"><h1>预览服务已就绪</h1></body></html>'
http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(page)
}).listen(port, '127.0.0.1')
`

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-preview-e2e-'))
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'preview-fixture', private: true, scripts: { dev: 'node server.js' } })
  )
  fs.writeFileSync(path.join(projectDir, 'server.js'), SERVER_JS)
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '预览验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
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

describe('设计画布本地预览', () => {
  it('启动预览后显示真实地址，新建帧直接指向它并加载成功', async () => {
    await openCanvas()
    await page.getByTestId('design-canvas-preview-start').click()

    // 预览就绪：工具条出现地址徽标
    await page.waitForSelector('[data-testid="design-canvas-preview-url"]', { timeout: 60000 })
    const url = (await page.getByTestId('design-canvas-preview-url').textContent()).trim()
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)

    const state = await page.evaluate((id) => window.api.canvas.previewState(id), project.id)
    expect(state.state).toBe('running')
    expect(state.url).toBe(url)

    // 新建帧：不再弹地址输入，直接指向预览
    await page.evaluate(() => {
      window.prompt = () => {
        throw new Error('不应再询问地址')
      }
    })
    await page.getByTestId('design-canvas-add-frame').click()
    await page.locator('[data-testid^="design-canvas-node-"]').first().waitFor({ timeout: 15000 })

    // 帧加载完成（原生视图 + did-finish-load）
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid^="design-canvas-node-"]')
        return el && el.textContent.includes('已连接预览')
      },
      null,
      { timeout: 30000 }
    )

    const doc = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const node = Object.values(doc.doc.nodes)[0]
    expect(node.content.homeUrl).toBe(url)

    // 停止预览后状态归零，帧视图卸载
    await page.getByTestId('design-canvas-preview-stop').click()
    await page.getByTestId('design-canvas-preview-start').waitFor({ timeout: 20000 })
    const stopped = await page.evaluate((id) => window.api.canvas.previewState(id), project.id)
    expect(stopped.state).toBe('stopped')
    expect(stopped.url).toBe(null)
  }, 120000)

  it('没有 dev 脚本的项目启动预览给出可读错误', async () => {
    fs.writeFileSync(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'no-dev', private: true, scripts: { build: 'tsc' } })
    )
    await openCanvas()
    await page.getByTestId('design-canvas-preview-start').click()
    const error = page.getByTestId('design-canvas-error')
    await error.waitFor({ timeout: 30000 })
    expect(await error.textContent()).toContain('dev')
    const state = await page.evaluate((id) => window.api.canvas.previewState(id), project.id)
    expect(state.state).toBe('failed')
  }, 60000)
})
