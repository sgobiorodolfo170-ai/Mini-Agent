import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project
let blocker = null

const SERVER_JS = `const http = require('http')
const port = Number(process.env.PORT)
http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><meta charset="utf-8"><h1>ok</h1>')
}).listen(port, '127.0.0.1')
`

// 这个用例会真实占用端口，单独一个文件避免影响其它用例。
describe('预览端口跟随', { hookTimeout: 180000 }, () => {
  beforeEach(async () => {
    ctx = await launchApp()
    page = ctx.win
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-port-'))
    fs.writeFileSync(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'port-fixture', private: true, scripts: { dev: 'node server.js' } })
    )
    fs.writeFileSync(path.join(projectDir, 'server.js'), SERVER_JS)
    project = await page.evaluate(
      (dir) => window.api.projects.create({ name: '端口跟随', path: dir }),
      projectDir
    )
  }, 180000)

  afterEach(async () => {
    // 先断连接再关 server：close() 会等连接耗尽，任一步失败都不该拖住后续用例。
    if (blocker) {
      try {
        blocker.closeAllConnections?.()
        await Promise.race([
          new Promise((resolve) => blocker.close(() => resolve())),
          new Promise((resolve) => setTimeout(resolve, 2000))
        ])
      } catch {
        // 已经关闭
      }
      blocker = null
    }
    if (ctx) {
      // 关窗前先把应用内的预览停掉，避免它连着占位 server 让 taskkill 迟迟不返回。
      try {
        const projectId = project && project.id
        if (projectId) {
          await Promise.race([
            ctx.win.evaluate((id) => window.api.canvas.stopPreview(id), projectId),
            new Promise((resolve) => setTimeout(resolve, 8000))
          ])
        }
      } catch {
        // 窗口可能已经不可用
      }
      await closeApp(ctx.electronApp, ctx.mock)
    }
    expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        fs.rmSync(projectDir, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }
  }, 180000)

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

  it('重启预览换了端口时，指向旧端口的帧自动跟随', async () => {
    await openCanvas()
    await page.getByTestId('design-canvas-preview-start').click()
    await page.waitForSelector('[data-testid="design-canvas-preview-url"]', { timeout: 60000 })
    const firstUrl = (await page.getByTestId('design-canvas-preview-url').textContent()).trim()
    const firstPort = Number(new URL(firstUrl).port)
    expect(firstPort).toBeGreaterThan(0)

    // 建一个指向该预览的帧
    await page.evaluate(() => {
      window.prompt = () => {
        throw new Error('不应询问地址')
      }
    })
    await page.getByTestId('design-canvas-add-frame').click()
    await page.locator('[data-testid^="design-canvas-node-"]').first().waitFor({ timeout: 15000 })

    // 停预览 → 占住旧端口 → 再启动，强制换端口
    await page.getByTestId('design-canvas-preview-stop').click()
    await page.getByTestId('design-canvas-preview-start').waitFor({ timeout: 30000 })

    blocker = net.createServer()
    await new Promise((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(firstPort, '127.0.0.1', resolve)
    })

    await page.getByTestId('design-canvas-preview-start').click()
    await page.waitForSelector('[data-testid="design-canvas-preview-url"]', { timeout: 90000 })
    const secondUrl = (await page.getByTestId('design-canvas-preview-url').textContent()).trim()
    const secondPort = Number(new URL(secondUrl).port)
    expect(secondPort).not.toBe(firstPort)

    // 帧的 homeUrl 跟着换到新端口，且与预览地址逐字一致
    await page.waitForFunction(
      async ({ id, url }) => {
        const snapshot = await window.api.canvas.snapshot(id)
        const node = Object.values(snapshot.doc.nodes)[0]
        return node && node.content.homeUrl === url
      },
      { id: project.id, url: secondUrl },
      { timeout: 20000 }
    )
  }, 240000)
})
