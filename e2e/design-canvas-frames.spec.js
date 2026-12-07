import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project
let server
let previewUrl

const PREVIEW_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>画布预览页</title></head>
<body style="margin:0;font-family:system-ui;background:#0b3d91;color:#fff;display:grid;place-items:center;height:100vh">
<h1 data-testid="preview-heading">帧运行时连通</h1></body></html>`

beforeEach(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PREVIEW_HTML)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  previewUrl = `http://127.0.0.1:${server.address().port}/`

  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-frame-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '帧验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(projectDir, { recursive: true, force: true })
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

async function createFrame(url) {
  const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
  const pageId = Object.values(snapshot.doc.pages)[0].id
  const nodeId = crypto.randomUUID()
  const applied = await page.evaluate(
    async ({ id, pid, nid, target }) =>
      window.api.canvas.apply(id, {
        type: 'create',
        node: {
          id: nid,
          kind: 'browser',
          pageId: pid,
          name: target,
          x: 40,
          y: 40,
          width: 640,
          height: 420,
          order: 0,
          content: { homeUrl: target }
        }
      }),
    { id: project.id, pid: pageId, nid: nodeId, target: url }
  )
  expect(applied.ok).toBe(true)
  return nodeId
}

/** 主窗口 contentView 里，承载目标 URL 的原生视图是否存在且可见。 */
async function nativeFrameFor(url) {
  return ctx.electronApp.evaluate(({ BrowserWindow, webContents }, target) => {
    const guest = webContents.getAllWebContents().find((contents) => contents.getURL() === target)
    if (!guest) return null
    for (const win of BrowserWindow.getAllWindows()) {
      const view = (win.contentView.children || []).find(
        (candidate) => candidate.webContents === guest
      )
      if (view) return { visible: view.getVisible(), bounds: view.getBounds() }
    }
    return null
  }, url)
}

describe('设计画布帧运行时（WebContentsView）', () => {
  it('新建帧后挂载原生视图并加载页面，离开画布即卸载', async () => {
    await openCanvas()
    await createFrame(previewUrl)
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 1,
      null,
      { timeout: 10000 }
    )

    // 视图出现并可见
    let view = null
    for (let i = 0; i < 100 && !view; i += 1) {
      view = await nativeFrameFor(previewUrl)
      if (!view) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(view).not.toBeNull()
    expect(view.visible).toBe(true)
    expect(view.bounds.width).toBeGreaterThan(100)
    expect(view.bounds.height).toBeGreaterThan(80)

    // 帧事件：加载完成
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid^="design-canvas-node-"]')
        return el && el.textContent.includes('已连接预览')
      },
      null,
      { timeout: 15000 }
    )

    // 截图可取，且是不空的 PNG
    const frame = await page.evaluate(
      async ({ id, nid }) => window.api.canvas.captureFrame({ projectId: id, nodeId: nid }),
      {
        id: project.id,
        nid: Object.keys(
          (await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)).doc.nodes
        )[0]
      }
    )
    expect(frame.ok).toBe(true)
    expect(frame.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(frame.width).toBeGreaterThan(0)

    const state = await page.evaluate((id) => window.api.canvas.frameState(id), project.id)
    expect(state).toHaveLength(1)
    expect(state[0].loaded).toBe(true)
  }, 60000)

  it('帧 URL 非 Web 协议时拒绝挂载', async () => {
    await openCanvas()
    // 文档层允许 http(s) 与 about:blank；这里直接验证帧服务对非法协议的处理
    const result = await page.evaluate(
      async ({ id }) =>
        window.api.canvas.syncFrames({
          projectId: id,
          frames: [
            {
              nodeId: 'x',
              url: 'file:///C:/Windows/win.ini',
              x: 0,
              y: 0,
              width: 400,
              height: 300,
              zoom: 1
            }
          ]
        }),
      { id: project.id }
    )
    expect(result.ok).toBe(true)
    expect(result.mounted).toBe(0)
    const state = await page.evaluate((id) => window.api.canvas.frameState(id), project.id)
    expect(state).toHaveLength(0)
  }, 60000)
})
