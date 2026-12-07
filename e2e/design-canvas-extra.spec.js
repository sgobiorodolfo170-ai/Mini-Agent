import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-more-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '画布补充验收', path: dir }),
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

describe('画布图片', () => {
  it('插入图片后节点出现、能读回 data URL，并等比不超过 640', async () => {
    const added = await page.evaluate(
      async ({ id, png }) =>
        window.api.canvas.addImage({
          projectId: id,
          dataUrl: `data:image/png;base64,${png}`,
          name: '参考图.png',
          width: 1920,
          height: 1080
        }),
      { id: project.id, png: PNG_1PX }
    )
    expect(added.ok).toBe(true)
    expect(added.node).toMatchObject({ kind: 'image', width: 640, height: 360 })
    expect(added.node.content.originalWidth).toBe(1920)

    const read = await page.evaluate(
      async ({ id, imageId }) => window.api.canvas.readImage({ projectId: id, imageId }),
      { id: project.id, imageId: added.node.content.imageId }
    )
    expect(read.ok).toBe(true)
    expect(read.dataUrl.startsWith('data:image/png;base64,')).toBe(true)

    // 打开画布能看到图片节点
    await openCanvas()
    await page.locator('[data-testid^="design-canvas-node-"]').first().waitFor({ timeout: 10000 })
    await page.waitForFunction(
      () => !!document.querySelector('[data-testid^="design-canvas-node-"] img'),
      null,
      { timeout: 10000 }
    )
  }, 90000)

  it('拒绝非图片数据，且不写入节点', async () => {
    const result = await page.evaluate(
      async (id) =>
        window.api.canvas.addImage({
          projectId: id,
          dataUrl: 'data:text/plain;base64,bm90IGFuIGltYWdl',
          name: 'x.txt',
          width: 10,
          height: 10
        }),
      project.id
    )
    expect(result.ok).toBe(false)
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    expect(Object.keys(snapshot.doc.nodes)).toHaveLength(0)
  }, 60000)
})

describe('帧视图保持', () => {
  it('切换到别的标签页再回来，帧视图复用而不是重建', async () => {
    await openCanvas()
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const pageId = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.apply(id, {
          type: 'create',
          node: {
            id: crypto.randomUUID(),
            kind: 'browser',
            pageId: pid,
            name: '保持测试',
            x: 40,
            y: 40,
            width: 600,
            height: 400,
            order: 0,
            content: { homeUrl: 'about:blank' }
          }
        }),
      { id: project.id, pid: pageId }
    )
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 1,
      null,
      { timeout: 15000 }
    )
    // 等界面把帧同步上来：节点 DOM 出现 ≠ 原生视图已挂载（同步是节流的）
    await page.waitForFunction(
      async (id) => {
        const frames = await window.api.canvas.frameState(id)
        return frames.length === 1
      },
      project.id,
      { timeout: 15000 }
    )
    const before = await page.evaluate((id) => window.api.canvas.frameState(id), project.id)
    expect(before).toHaveLength(1)

    // 隐藏（模拟切走再回来）
    await page.evaluate(
      async ({ id, frames }) =>
        window.api.canvas.syncFrames({ projectId: id, frames, visible: false }),
      {
        id: project.id,
        frames: before.map((f) => ({
          nodeId: f.nodeId,
          url: f.url,
          x: 40,
          y: 40,
          width: 600,
          height: 400,
          zoom: 1
        }))
      }
    )
    const hidden = await page.evaluate((id) => window.api.canvas.frameState(id), project.id)
    expect(hidden).toHaveLength(1)
    expect(hidden[0].visible).toBe(false)

    // 再显示：同一个视图还在（没有重建导致的 loaded=false）
    await page.evaluate(
      async ({ id, frames }) => window.api.canvas.syncFrames({ projectId: id, frames }),
      {
        id: project.id,
        frames: hidden.map((f) => ({
          nodeId: f.nodeId,
          url: f.url,
          x: 80,
          y: 60,
          width: 600,
          height: 400,
          zoom: 1
        }))
      }
    )
    const shown = await page.evaluate((id) => window.api.canvas.frameState(id), project.id)
    expect(shown).toHaveLength(1)
    expect(shown[0].visible).toBe(true)
    expect(shown[0].rect).toMatchObject({ x: 80, y: 60 })
  }, 90000)

  it('release 会立即销毁视图（关标签/切项目）', async () => {
    await openCanvas()
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const pageId = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.apply(id, {
          type: 'create',
          node: {
            id: crypto.randomUUID(),
            kind: 'browser',
            pageId: pid,
            name: '释放测试',
            x: 0,
            y: 0,
            width: 500,
            height: 360,
            order: 0,
            content: { homeUrl: 'about:blank' }
          }
        }),
      { id: project.id, pid: pageId }
    )
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 1,
      null,
      { timeout: 15000 }
    )
    // 等视图真正挂载再 release，否则测的是"还没挂上就释放"
    await page.waitForFunction(
      async (id) => (await window.api.canvas.frameState(id)).length === 1,
      project.id,
      { timeout: 15000 }
    )
    await page.evaluate(
      async (id) => window.api.canvas.syncFrames({ projectId: id, frames: [], release: true }),
      project.id
    )
    // 界面有 33ms 的帧同步节流：等一个窗口过去，确认它没有把视图又挂回来
    await new Promise((resolve) => setTimeout(resolve, 200))
    const after = await page.evaluate((id) => window.api.canvas.frameState(id), project.id)
    expect(after).toHaveLength(0)
  }, 90000)
})

describe('数据导出', () => {
  it('导出的备份包含画布文档与注册表', async () => {
    const pageId = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.pages)[0].id
    }, project.id)
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.apply(id, [
          {
            type: 'create',
            node: {
              id: crypto.randomUUID(),
              kind: 'text',
              pageId: pid,
              name: '导出标记',
              x: 10,
              y: 10,
              width: 320,
              height: 72,
              order: 0,
              content: { text: '导出应包含我', size: 'medium' }
            }
          }
        ]),
      { id: project.id, pid: pageId }
    )
    // 走真实导出通道：替换系统保存对话框，然后读回写入的文件。
    const target = path.join(projectDir, 'backup.json')
    await ctx.electronApp.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
    }, target)
    await page.evaluate(() => window.api.data.export({ includeKeys: false }))
    const data = JSON.parse(fs.readFileSync(target, 'utf8'))
    const exported = {
      docs: (data.canvasDocs || []).length,
      ops: (data.canvasOps || []).length,
      registry: (data.canvasRegistry || []).length,
      text: (data.canvasDocs || [])
        .flatMap((row) => Object.values(JSON.parse(row.doc).nodes))
        .some((node) => node.content && node.content.text === '导出应包含我')
    }
    expect(exported.docs).toBe(1)
    expect(exported.ops).toBeGreaterThan(0)
    expect(exported.registry).toBeGreaterThan(0)
    expect(exported.text).toBe(true)
  }, 90000)

  async function seedFrame() {
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const pageId = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.apply(id, {
          type: 'create',
          node: {
            id: crypto.randomUUID(),
            kind: 'browser',
            pageId: pid,
            name: '尺寸验收',
            x: 40,
            y: 40,
            width: 900,
            height: 620,
            order: 0,
            content: { homeUrl: 'http://localhost:5173' }
          }
        }),
      { id: project.id, pid: pageId }
    )
    await openCanvas()
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 1,
      null,
      { timeout: 15000 }
    )
    await page.locator('[data-testid="canvas-frame-select-shield"]').first().click()
  }

  it('设备预设把选中的帧改成对应尺寸，并显示尺寸徽标', async () => {
    await seedFrame()

    // 选中后才出现尺寸按钮，默认 900×620 不属于任何预设
    await page.getByTestId('design-canvas-device').waitFor({ timeout: 5000 })
    expect((await page.getByTestId('design-canvas-device').textContent()).trim()).toBe('尺寸')
    expect(await page.getByTestId('design-canvas-size').textContent()).toContain('900')

    await page.getByTestId('design-canvas-device').click()
    await page.getByTestId('design-canvas-device-phone').click()

    // 文档真的改了尺寸（不是只改视图）
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        const node = Object.values(snapshot.doc.nodes)[0]
        return node && node.width === 390 && node.height === 844
      },
      project.id,
      { timeout: 10000 }
    )
    expect((await page.getByTestId('design-canvas-device').textContent()).trim()).toBe('手机')
    expect(await page.getByTestId('design-canvas-size').textContent()).toContain('390')

    // 切到平板，再切回桌面
    await page.getByTestId('design-canvas-device').click()
    await page.getByTestId('design-canvas-device-tablet').click()
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.values(snapshot.doc.nodes)[0].width === 834
      },
      project.id,
      { timeout: 10000 }
    )
  }, 90000)

  it('预设尺寸可撤销回原尺寸', async () => {
    await seedFrame()
    const before = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes)[0]
    }, project.id)

    await page.getByTestId('design-canvas-device').click()
    await page.getByTestId('design-canvas-device-phone').click()
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.values(snapshot.doc.nodes)[0].width === 390
      },
      project.id,
      { timeout: 10000 }
    )

    // 撤销回原尺寸
    await page.getByTestId('design-canvas-undo').click()
    await page.waitForFunction(
      async ({ id, width }) => {
        const snapshot = await window.api.canvas.snapshot(id)
        return Object.values(snapshot.doc.nodes)[0].width === width
      },
      { id: project.id, width: before.width },
      { timeout: 10000 }
    )
  }, 90000)
})
