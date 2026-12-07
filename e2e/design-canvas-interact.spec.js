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
let hits = 0

const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>交互帧</title></head>
<body style="margin:0;font-family:system-ui">
  <h1 id="hero" style="padding:24px">画布帧交互验收</h1>
  <button id="go">去下一页</button>
</body></html>`
const PAGE2 = `<!doctype html><html><head><meta charset="utf-8"><title>第二页</title></head>
<body style="margin:0"><h1 id="second">第二页</h1></body></html>`

beforeEach(async () => {
  hits = 0
  server = http.createServer((req, res) => {
    hits += 1
    const body = req.url.startsWith('/second') ? PAGE2 : HTML
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  previewUrl = `http://127.0.0.1:${server.address().port}/`

  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-interact-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '帧交互验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
  await new Promise((resolve) => server.close(resolve))
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(projectDir, { recursive: true, force: true })
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
})

async function createFrame(url) {
  const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
  const pageId = Object.values(snapshot.doc.pages)[0].id
  const nodeId = crypto.randomUUID()
  await page.evaluate(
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
          width: 800,
          height: 560,
          order: 0,
          content: { homeUrl: target }
        }
      }),
    { id: project.id, pid: pageId, nid: nodeId, target: url }
  )
  return nodeId
}

async function mountFrame(nodeId) {
  // 直接驱动同步通道：等价于画布视图在相机/drag 后做的事
  await page.evaluate(
    async ({ id, nid, url }) =>
      window.api.canvas.syncFrames({
        projectId: id,
        frames: [{ nodeId: nid, url, x: 60, y: 80, width: 800, height: 560, zoom: 1 }]
      }),
    { id: project.id, nid: nodeId, url: previewUrl }
  )
}

describe('画布帧的刷新与导航', () => {
  it('刷新会让页面重新请求', async () => {
    const nodeId = await createFrame(previewUrl)
    await mountFrame(nodeId)
    await page.waitForFunction(
      async ({ id, nid }) => {
        const state = await window.api.canvas.frameState(id)
        return state.some((item) => item.nodeId === nid && item.loaded)
      },
      { id: project.id, nid: nodeId },
      { timeout: 20000 }
    )
    const before = hits
    const result = await page.evaluate(
      async ({ id, nid }) => window.api.canvas.reloadFrame({ projectId: id, nodeId: nid }),
      { id: project.id, nid: nodeId }
    )
    expect(result.ok).toBe(true)
    await page
      .waitForFunction((count) => count > 0, hits - before, { timeout: 1000 })
      .catch(() => {})
    // 等待真的多了一次请求
    for (let i = 0; i < 50 && hits <= before; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(hits).toBeGreaterThan(before)
  }, 90000)

  it('未挂载的帧刷新与前进后退返回可读原因，而不是抛错', async () => {
    const reload = await page.evaluate(
      async (id) => window.api.canvas.reloadFrame({ projectId: id, nodeId: 'ghost' }),
      project.id
    )
    expect(reload.ok).toBe(false)
    expect(reload.reason).toContain('未挂载')
    const back = await page.evaluate(
      async (id) => window.api.canvas.backFrame({ projectId: id, nodeId: 'ghost' }),
      project.id
    )
    expect(back.ok).toBe(false)
  }, 60000)
})

describe('画布帧选元素', () => {
  it('选取元素后返回标签、选择器与文本，可直接拼进对话上下文', async () => {
    const nodeId = await createFrame(previewUrl)
    await mountFrame(nodeId)
    await page.waitForFunction(
      async ({ id, nid }) => {
        const state = await window.api.canvas.frameState(id)
        return state.some((item) => item.nodeId === nid && item.loaded)
      },
      { id: project.id, nid: nodeId },
      { timeout: 20000 }
    )

    // 先在主进程登记选取（返回 promise），再等检查器注入，最后由真实鼠标事件选中 h1。
    const picking = page.evaluate(
      async ({ id, nid }) => window.api.canvas.pickInFrame({ projectId: id, nodeId: nid }),
      { id: project.id, nid: nodeId }
    )
    for (let i = 0; i < 100; i += 1) {
      const armed = await ctx.electronApp.evaluate(({ webContents }, target) => {
        const guest = webContents
          .getAllWebContents()
          .find((contents) => contents.getURL() === target)
        if (!guest) return false
        return guest.executeJavaScript(`!!window['__miniAgentElementInspectorV1']`)
      }, previewUrl)
      if (armed) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    await ctx.electronApp.evaluate(async ({ webContents }, target) => {
      const guest = webContents.getAllWebContents().find((contents) => contents.getURL() === target)
      const point = await guest.executeJavaScript(
        `(() => { const h = document.getElementById('hero'); const r = h.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`
      )
      guest.sendInputEvent({
        type: 'mouseDown',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1
      })
      guest.sendInputEvent({
        type: 'mouseUp',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1
      })
    }, previewUrl)

    const result = await picking
    expect(result.ok).toBe(true)
    expect(result.selected.tagName).toBe('h1')
    expect(result.selected.text).toContain('画布帧交互验收')
    // 有 id 时选择器用 #id，比 tag 更精确
    expect(result.selected.selector).toContain('hero')
    expect(result.selected.rect.width).toBeGreaterThan(0)
  }, 90000)

  it('取消选取返回 cancelled，不会留下半截状态', async () => {
    const nodeId = await createFrame(previewUrl)
    await mountFrame(nodeId)
    await page.waitForFunction(
      async ({ id, nid }) => {
        const state = await window.api.canvas.frameState(id)
        return state.some((item) => item.nodeId === nid && item.loaded)
      },
      { id: project.id, nid: nodeId },
      { timeout: 20000 }
    )
    const picking = page.evaluate(
      async ({ id, nid }) => window.api.canvas.pickInFrame({ projectId: id, nodeId: nid }),
      { id: project.id, nid: nodeId }
    )
    await new Promise((resolve) => setTimeout(resolve, 800))
    const cancelled = await page.evaluate(
      async ({ id, nid }) => window.api.canvas.cancelFramePick({ projectId: id, nodeId: nid }),
      { id: project.id, nid: nodeId }
    )
    expect(cancelled.ok).toBe(true)
    const result = await picking
    expect(result.ok).toBe(false)
  }, 90000)
})

describe('画布快捷键与重命名', () => {
  async function openCanvasWithFrame() {
    const nodeId = await createFrame(previewUrl)
    // 直接打开画布（不挂原生视图，避免原生层吃掉键盘焦点）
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
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 1,
      null,
      { timeout: 15000 }
    )
    return nodeId
  }

  it('Delete 删除选中对象，Ctrl+Z 撤销回来', async () => {
    await openCanvasWithFrame()
    await page.locator('[data-testid="canvas-frame-select-shield"]').first().click()
    await page.keyboard.press('Delete')

    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.keys(snapshot.doc.nodes).length === 0
      },
      project.id,
      { timeout: 10000 }
    )

    await page.keyboard.press('Control+z')
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.keys(snapshot.doc.nodes).length === 1
      },
      project.id,
      { timeout: 10000 }
    )
  }, 90000)

  it('Ctrl+D 复制选中对象，副本偏移 40px', async () => {
    await openCanvasWithFrame()
    await page.locator('[data-testid="canvas-frame-select-shield"]').first().click()
    await page.keyboard.press('Control+d')
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.keys(snapshot.doc.nodes).length === 2
      },
      project.id,
      { timeout: 10000 }
    )
    const nodes = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes)
    }, project.id)
    const x = nodes.map((node) => node.x).sort((a, b) => a - b)
    expect(x[1] - x[0]).toBe(40)
  }, 90000)

  it('Ctrl+C / Ctrl+V 在同一页粘贴出新对象', async () => {
    await openCanvasWithFrame()
    await page.locator('[data-testid="canvas-frame-select-shield"]').first().click()
    await page.keyboard.press('Control+c')
    await page.keyboard.press('Control+v')
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.keys(snapshot.doc.nodes).length === 2
      },
      project.id,
      { timeout: 10000 }
    )
  }, 90000)

  it('粘贴到另一页会落到当前页', async () => {
    await openCanvasWithFrame()
    await page.locator('[data-testid="canvas-frame-select-shield"]').first().click()
    await page.keyboard.press('Control+c')
    // 新建并切换到第二页
    await page.evaluate(() => {
      window.prompt = () => '第二页'
    })
    await page.getByTestId('design-canvas-page-add').click()
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 0,
      null,
      { timeout: 10000 }
    )
    await page.keyboard.press('Control+v')
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        const pages = Object.values(snapshot.doc.pages).sort((a, b) => a.order - b.order)
        const second = pages[1]
        const nodes = Object.values(snapshot.doc.nodes)
        return nodes.length === 2 && nodes.some((node) => node.pageId === second.id)
      },
      project.id,
      { timeout: 10000 }
    )
  }, 90000)

  it('F2 重命名选中对象，回车提交', async () => {
    await openCanvasWithFrame()
    await page.locator('[data-testid="canvas-frame-select-shield"]').first().click()
    await page.keyboard.press('F2')
    const input = page.getByTestId('design-canvas-rename-input')
    await input.waitFor({ timeout: 5000 })
    await input.fill('首页 · 手机版')
    await input.press('Enter')
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.values(snapshot.doc.nodes)[0].name === '首页 · 手机版'
      },
      project.id,
      { timeout: 10000 }
    )
    // 重命名后可撤销
    await page.keyboard.press('Control+z')
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.values(snapshot.doc.nodes)[0].name !== '首页 · 手机版'
      },
      project.id,
      { timeout: 10000 }
    )
  }, 90000)

  it('在输入框里按 Delete 不会误删画布对象', async () => {
    await openCanvasWithFrame()
    await page.locator('[data-testid="canvas-frame-select-shield"]').first().click()
    await page.keyboard.press('F2')
    const input = page.getByTestId('design-canvas-rename-input')
    await input.waitFor({ timeout: 5000 })
    // 确认输入框真的拿到了焦点（否则这条用例会变成假阳性）
    expect(await input.evaluate((el) => el === document.activeElement)).toBe(true)
    await input.press('End')
    await input.press('Delete')
    await input.press('Backspace')
    // 对象仍在，且改名输入框还开着
    const state = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return {
        count: Object.keys(snapshot.doc.nodes).length,
        renaming: !!document.querySelector('[data-testid="design-canvas-rename-input"]')
      }
    }, project.id)
    expect(state.count).toBe(1)
    expect(state.renaming).toBe(true)
    await input.press('Escape')
  }, 90000)
})
