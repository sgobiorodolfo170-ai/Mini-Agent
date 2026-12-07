import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-p2-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: 'P2 验收', path: dir }),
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

/** 主进程写入后会广播 canvas:updated，界面自动重载；这里等节点真的出现在 DOM 上。 */
async function waitForNodeCount(count, timeout = 15000) {
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === n,
    count,
    { timeout }
  )
}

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

/** 直接落两个文本节点，位置可控，便于验证吸附。 */
async function seedTexts(nodes) {
  const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
  const pageId = Object.values(snapshot.doc.pages)[0].id
  await page.evaluate(
    async ({ id, pid, list }) => {
      // 内核要求节点自带 id：手写 op 不能指望服务端补
      const created = await window.api.canvas.applyMany(
        id,
        list.map((node, index) => ({
          type: 'create',
          node: {
            id: node.id || `seed-${index}-${Date.now()}`,
            kind: 'text',
            pageId: pid,
            name: node.name,
            x: node.x,
            y: node.y,
            width: node.width || 200,
            height: node.height || 80,
            order: node.order || 0,
            content: { text: node.name, size: 'medium' }
          }
        }))
      )
      if (!created.ok) throw new Error(created.reason)
    },
    { id: project.id, pid: pageId, list: nodes }
  )
  return pageId
}

describe('画布 P2：框选 / 缩放 / 小地图', () => {
  it('框选开关切换后，拖拽空白处会选中范围内的对象', async () => {
    await openCanvas()
    await seedTexts([
      { name: 'A', x: 0, y: 0, order: 0 },
      { name: 'B', x: 400, y: 0, order: 1 }
    ])
    await waitForNodeCount(2)

    const toggle = page.getByTestId('design-canvas-marquee-toggle')
    expect(await toggle.textContent()).toContain('框选')
    await toggle.click()
    expect(await toggle.textContent()).toContain('框选中')

    // 框选必须从真正的空白处起拖：节点盒在画布内，起点要避开所有节点
    const surface = page.getByTestId('design-canvas-surface')
    const box = await surface.boundingBox()
    const rects = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid^="design-canvas-node-"]')).map((el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
      })
    )
    // 起点选在"所有节点下方"的空白带，终点选在"所有节点上方"（反向拖也能框住）
    const startX = Math.min(...rects.map((r) => r.left)) - 40
    const startY = Math.max(...rects.map((r) => r.bottom)) + 40
    const endX = Math.max(...rects.map((r) => r.right)) + 40
    const endY = Math.min(...rects.map((r) => r.top)) - 40
    await page.mouse.move(Math.max(startX, box.x + 4), Math.min(startY, box.y + box.height - 4))
    await page.mouse.down()
    await page.mouse.move(Math.min(endX, box.x + box.width - 4), Math.max(endY, box.y + 4), {
      steps: 14
    })

    // 先确认"框真的出现了"——这是拖拽已被识别的确定性信号。
    // 不这么断言的话，起点若意外落在节点上，后面只会看到"选中数一直不是 2"，
    // 分不清是框选没触发还是选中没生效。
    const marquee = page.getByTestId('design-canvas-marquee')
    await marquee.waitFor({ timeout: 5000 })
    const rect = await marquee.boundingBox()
    expect(rect.width).toBeGreaterThan(100)
    expect(rect.height).toBeGreaterThan(50)

    await page.mouse.up()
    // 松手后框消失：选中已在 onMarqueeEnd 里同步提交
    await marquee.waitFor({ state: 'detached', timeout: 5000 })

    // 两个节点都被框住：选中数应等于 2。
    // 这里只需等 Vue 的一次渲染（选中态在上一行已同步设置），不需要"赌" 20 秒。
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="design-canvas-size"]').length === 2,
      undefined,
      { timeout: 5000 }
    )
    const selected = await page.evaluate(
      () => document.querySelectorAll('[data-testid="design-canvas-size"]').length
    )
    expect(selected).toBe(2)
  }, 90000)

  it('缩放百分比显示真实值，点击回到 100%', async () => {
    await openCanvas()
    await seedTexts([{ name: 'A', x: 0, y: 0 }])
    await waitForNodeCount(1)
    const zoom = page.getByTestId('design-canvas-zoom')
    await zoom.waitFor({ timeout: 10000 })
    // 初始打开走 fitView，通常不是 100%
    const initial = (await zoom.textContent()).trim()
    expect(initial).toMatch(/^\d+%$/)

    await zoom.click()
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="design-canvas-zoom"]')
        return el && el.textContent.trim() === '100%'
      },
      undefined,
      { timeout: 10000 }
    )
  }, 90000)

  it('小地图可开关，开启时渲染出节点', async () => {
    await openCanvas()
    await seedTexts([{ name: 'A', x: 0, y: 0 }])
    await waitForNodeCount(1)
    await page.getByTestId('design-canvas-minimap').waitFor({ timeout: 10000 })

    const toggle = page.getByTestId('design-canvas-minimap-toggle')
    await toggle.click()
    await page.getByTestId('design-canvas-minimap').waitFor({ state: 'detached', timeout: 10000 })
    await toggle.click()
    await page.getByTestId('design-canvas-minimap').waitFor({ timeout: 10000 })
  }, 90000)
})

describe('画布 P2：对齐吸附', () => {
  it('拖动时靠近对方边缘会吸附，并落库为整数坐标', async () => {
    await openCanvas()
    await seedTexts([
      { name: 'A', x: 0, y: 0, order: 0 },
      { name: 'B', x: 300, y: 300, order: 1 }
    ])
    await waitForNodeCount(2)
    // 先把缩放固定到 100%：fitView 的缩放每次都不同，会让"按屏幕像素算位移"不稳
    await page.getByTestId('design-canvas-zoom').click()
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="design-canvas-zoom"]')
        return el && el.textContent.trim() === '100%'
      },
      undefined,
      { timeout: 10000 }
    )

    // 节点 DOM 盒与模型坐标有若干像素偏差（边框/缩放），所以不按绝对坐标一次到位：
    // 反复"读模型 → 按剩余差拖动"，直到落在 6px 阈值内被吸附。
    const model = async () =>
      page.evaluate(async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        const list = Object.values(snapshot.doc.nodes)
        return {
          a: list.find((node) => node.name === 'A'),
          b: list.find((node) => node.name === 'B')
        }
      }, project.id)

    let aligned = false
    for (let attempt = 0; attempt < 8 && !aligned; attempt += 1) {
      const { a, b } = await model()
      if (b.x === a.x) {
        aligned = true
        break
      }
      const zoom =
        Number(
          ((await page.getByTestId('design-canvas-zoom').textContent()) || '100%').replace('%', '')
        ) / 100
      // 按模型的 id 定位，不靠 DOM 顺序
      const boxB = await page.locator(`[data-testid="design-canvas-node-${b.id}"]`).boundingBox()
      if (!boxB) throw new Error('找不到 B 节点的 DOM 盒')
      const grabX = boxB.x + boxB.width / 2
      const grabY = boxB.y + boxB.height / 2
      // 目标：B 左边缘 = A 左边缘 + 3（阈值内），第一次之后按剩余差修正
      const delta = (a.x + 3 - b.x) * (zoom || 1)
      await page.mouse.move(grabX, grabY)
      await page.mouse.down()
      await page.mouse.move(grabX + delta, grabY, { steps: 12 })
      await page.mouse.up()
      await new Promise((resolve) => setTimeout(resolve, 400))
    }

    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        const node = Object.values(snapshot.doc.nodes).find((item) => item.name === 'B')
        return node && node.x === 0
      },
      project.id,
      { timeout: 15000 }
    )
    const after = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      const node = Object.values(snapshot.doc.nodes).find((item) => item.name === 'B')
      return { x: node.x, y: node.y }
    }, project.id)
    const a = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes).find((item) => item.name === 'A')
    }, project.id)
    expect(after.x).toBe(a.x)
    expect(Number.isInteger(after.x)).toBe(true)
  }, 120000)
})

describe('画布 P2：滚轮透传', () => {
  it('滚轮落在帧上时转给帧，画布不缩放', async () => {
    await openCanvas()
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const pageId = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.apply(id, [
          {
            type: 'create',
            node: {
              id: `frame-${Date.now()}`,
              kind: 'browser',
              pageId: pid,
              name: '滚动帧',
              x: 40,
              y: 40,
              width: 500,
              height: 400,
              order: 0,
              content: { homeUrl: 'about:blank' }
            }
          }
        ]),
      { id: project.id, pid: pageId }
    )
    await waitForNodeCount(1)

    const before = await page.getByTestId('design-canvas-zoom').textContent()
    const shield = page.locator('[data-testid="canvas-frame-select-shield"]').first()
    const box = await shield.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 240)
    await new Promise((resolve) => setTimeout(resolve, 300))

    // 关键断言：滚轮没有改变画布缩放（说明被我们拦下并转给了帧）
    const after = (await page.getByTestId('design-canvas-zoom').textContent()).trim()
    expect(after).toBe(before.trim())

    const frames = await page.evaluate((id) => window.api.canvas.frameState(id), project.id)
    expect(frames.length).toBe(1)
  }, 120000)
})
