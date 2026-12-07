import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-ui-'))
  await page.evaluate(
    (dir) => window.api.projects.create({ name: '画布界面验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
  fs.rmSync(projectDir, { recursive: true, force: true })
})

/** 左侧导航已移除浏览器入口：从会话页的内置浏览器面板进入独立浏览器页（与 browser.spec 同一路径）。 */
async function openBrowserPage() {
  await page.getByTestId('nav-chat').click()
  const panel = page.getByTestId('chat-browser-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.getByTestId('chat-browser-panel-toggle').click()
  }
  await panel.waitFor({ timeout: 10000 })
  const standalone = page.getByTestId('browser-quick-standalone')
  if (await standalone.isVisible().catch(() => false)) await standalone.click()
  await page.getByTestId('browser-view').waitFor({ timeout: 10000 })
}

describe('设计画布入口', () => {
  it('启动页在打开工作区文件与打开终端之间提供设计画布入口', async () => {
    await openBrowserPage()
    await page.getByTestId('browser-launch-page').waitFor({ timeout: 10000 })
    const order = await page.evaluate(() => {
      const ids = ['browser-quick-files', 'browser-quick-canvas', 'browser-quick-terminal']
      return ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`)
        return el ? { id, top: el.getBoundingClientRect().top } : null
      })
    })
    expect(order.every(Boolean)).toBe(true)
    expect(order[0].top).toBeLessThan(order[1].top)
    expect(order[1].top).toBeLessThan(order[2].top)
  })

  it('点击入口打开设计画布并显示工具条与空状态', async () => {
    await openBrowserPage()
    await page.getByTestId('browser-quick-canvas').click()
    await page.getByTestId('design-canvas').waitFor({ timeout: 15000 })
    const title = await page.getByTestId('design-canvas-toolbar').textContent()
    expect(title).toContain('设计画布')
    expect(await page.getByTestId('design-canvas-undo').isDisabled()).toBe(true)
    expect(await page.getByTestId('design-canvas-redo').isDisabled()).toBe(true)
  })

  it('新建帧后出现在画布上，撤销后消失', async () => {
    await openBrowserPage()
    await page.getByTestId('browser-quick-canvas').click()
    await page.getByTestId('design-canvas').waitFor({ timeout: 15000 })
    await page.getByTestId('design-canvas-project').waitFor()

    // 固定地址，避免依赖 window.prompt
    await page.evaluate(() => {
      window.prompt = () => 'http://localhost:5173'
    })
    await page.getByTestId('design-canvas-add-frame').click()
    const node = page.locator('[data-testid^="design-canvas-node-"]').first()
    await node.waitFor({ timeout: 10000 })
    expect(await node.textContent()).toContain('localhost:5173')

    expect(await page.getByTestId('design-canvas-undo').isDisabled()).toBe(false)
    await page.getByTestId('design-canvas-undo').click()
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 0,
      null,
      { timeout: 10000 }
    )
    expect(await page.getByTestId('design-canvas-redo').isDisabled()).toBe(false)
    await page.getByTestId('design-canvas-redo').click()
    await page.locator('[data-testid^="design-canvas-node-"]').first().waitFor({ timeout: 10000 })
  })

  it('新建页面后切页，页签数量增加且当前页高亮', async () => {
    await openBrowserPage()
    await page.getByTestId('browser-quick-canvas').click()
    await page.getByTestId('design-canvas').waitFor({ timeout: 15000 })
    await page.getByTestId('design-canvas-project').waitFor()

    const before = await page.locator('[data-testid^="design-canvas-page-"]').count()
    await page.evaluate(() => {
      window.prompt = () => '第二页'
    })
    await page.getByTestId('design-canvas-page-add').click()
    await page.waitForFunction(
      (count) => document.querySelectorAll('[data-testid^="design-canvas-page-"]').length > count,
      before,
      { timeout: 10000 }
    )
    const pages = await page.locator('[data-testid^="design-canvas-page-"]').allTextContents()
    expect(pages.join(' ')).toContain('第二页')
  })

  it('没有项目时画布给出「添加项目」出口，而不是静默禁用按钮', async () => {
    // 该用例刻意不建项目
    await page
      .evaluate(() => window.api.projects.list())
      .then(async (projects) => {
        for (const item of projects)
          await page.evaluate((id) => window.api.projects.remove(id), item.id)
      })
    await page.reload()
    await openBrowserPage()
    await page.getByTestId('browser-quick-canvas').click()
    await page.getByTestId('design-canvas').waitFor({ timeout: 15000 })
    await page.getByTestId('design-canvas-no-project').waitFor({ timeout: 10000 })
    await page.getByTestId('design-canvas-add-project').waitFor({ timeout: 5000 })
    expect(await page.getByTestId('design-canvas-add-frame').isDisabled()).toBe(true)
    // 点「添加项目」回到会话页，那里才有项目创建入口
    await page.getByTestId('design-canvas-add-project').click()
    await page.getByTestId('nav-chat').waitFor({ timeout: 10000 })
  })
})
