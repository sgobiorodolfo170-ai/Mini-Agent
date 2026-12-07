import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>草图</title>
<style>html,body{margin:0}h1{padding:32px;font:600 28px system-ui}</style></head>
<body><h1 id="hero">位图验收</h1></body></html>`

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PDF_SIGNATURE = Buffer.from('%PDF')

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-artifact-render-e2e-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '草图位图验收', path: dir }),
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

async function stubSave(file) {
  await ctx.electronApp.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
  }, file)
}

describe('草图位图产物', () => {
  it('导出 PNG 是真实 2 倍图，导出 PDF 是合法 PDF', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '位图', html, width: 800, height: 600 }),
      PAGE
    )
    expect(created.ok).toBe(true)

    const pngPath = path.join(projectDir, 'artifact.png')
    await stubSave(pngPath)
    const png = await page.evaluate(
      async (id) => window.api.artifact.exportHtml({ id, format: 'png' }),
      created.artifact.id
    )
    expect(png.ok).toBe(true)
    expect(png.format).toBe('png')
    expect(png.width).toBe(1600)
    expect(png.height).toBe(1200)
    const bytes = fs.readFileSync(pngPath)
    expect(bytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)
    // 文件里记录的真实尺寸与返回一致
    expect(bytes.readUInt32BE(16)).toBe(1600)
    expect(bytes.readUInt32BE(20)).toBe(1200)

    const pdfPath = path.join(projectDir, 'artifact.pdf')
    await stubSave(pdfPath)
    const pdf = await page.evaluate(
      async (id) => window.api.artifact.exportHtml({ id, format: 'pdf' }),
      created.artifact.id
    )
    expect(pdf.ok).toBe(true)
    expect(fs.readFileSync(pdfPath).subarray(0, 4).equals(PDF_SIGNATURE)).toBe(true)
  }, 180000)

  it('PNG 里真的有画面内容，而不只是一张全白图', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '内容', html, width: 600, height: 400 }),
      PAGE
    )
    await stubSave(path.join(projectDir, 'content.png'))
    const result = await page.evaluate(
      async (id) => window.api.artifact.exportHtml({ id, format: 'png', allowSensitive: true }),
      created.artifact.id
    )
    expect(result.ok).toBe(true)
    // 用主进程解码 PNG，统计非白像素：纯白图说明文字没画进去
    const stats = await ctx.electronApp.evaluate(
      async ({ nativeImage }, file) => {
        const image = nativeImage.createFromPath(file)
        const size = image.getSize()
        const bitmap = image.toBitmap()
        let ink = 0
        for (let i = 0; i < bitmap.length; i += 4) {
          if (bitmap[i] < 200 || bitmap[i + 1] < 200 || bitmap[i + 2] < 200) ink += 1
        }
        return { size, ink }
      },
      path.join(projectDir, 'content.png')
    )
    expect(stats.size.width).toBe(1200)
    expect(stats.ink).toBeGreaterThan(500)
  }, 180000)

  it('缩略图返回 data URL，且内容改动后不会沿用旧图', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '缩略', html, width: 900, height: 600 }),
      PAGE
    )
    const first = await page.evaluate(
      async (id) => window.api.artifact.thumbnail({ id }),
      created.artifact.id
    )
    expect(first.ok).toBe(true)
    expect(first.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(first.cached).toBe(false)

    const second = await page.evaluate(
      async (id) => window.api.artifact.thumbnail({ id }),
      created.artifact.id
    )
    expect(second.cached).toBe(true)
    expect(second.dataUrl).toBe(first.dataUrl)

    await page.evaluate(async ({ id, html }) => window.api.artifact.set({ id, html }), {
      id: created.artifact.id,
      html: PAGE.replace('位图验收', '换了一版')
    })
    const third = await page.evaluate(
      async (id) => window.api.artifact.thumbnail({ id }),
      created.artifact.id
    )
    expect(third.cached).toBe(false)
    expect(third.dataUrl).not.toBe(first.dataUrl)
  }, 180000)

  it('双击草图打开源码面板，保存后画布与磁盘同步更新', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '可编辑', html }),
      PAGE
    )
    const placed = await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '可编辑' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    expect(placed.ok).toBe(true)
    await openCanvas()
    const node = page.locator('[data-testid="design-canvas-artifact"]').first()
    await node.waitFor({ timeout: 15000 })

    // iframe 在 sandbox 里吃不到事件，双击落在节点外壳上
    await node.dblclick()
    const panel = page.getByTestId('artifact-editor')
    await panel.waitFor({ timeout: 10000 })
    const source = page.getByTestId('artifact-editor-source')
    expect(await source.inputValue()).toContain('位图验收')

    await source.fill(PAGE.replace('位图验收', '面板改过'))
    await page.getByTestId('artifact-editor-save').click()
    await panel.waitFor({ state: 'detached', timeout: 10000 })

    // 磁盘上是新内容
    const disk = fs.readFileSync(
      path.join(ctx.userData, 'artifacts', created.artifact.id, 'pages', 'index.html'),
      'utf8'
    )
    expect(disk).toContain('面板改过')

    // 画布跟着刷新
    await page.waitForFunction(
      () =>
        Array.from(
          document.querySelectorAll('[data-testid^="design-canvas-artifact-frame-"]')
        ).some((el) => (el.getAttribute('srcdoc') || '').includes('面板改过')),
      undefined,
      { timeout: 15000 }
    )
  }, 180000)

  it('面板打开期间内容被别人改过时，保存返回 stale 且不覆盖', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '冲突', html }),
      PAGE
    )
    await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '冲突' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    await openCanvas()
    const node = page.locator('[data-testid="design-canvas-artifact"]').first()
    await node.waitFor({ timeout: 15000 })
    await node.dblclick()
    await page.getByTestId('artifact-editor').waitFor({ timeout: 10000 })

    // 面板开着的时候，Agent 改过一次
    await page.evaluate(async ({ id, html }) => window.api.artifact.set({ id, html }), {
      id: created.artifact.id,
      html: PAGE.replace('位图验收', 'Agent 的版本')
    })

    await page.getByTestId('artifact-editor-source').fill(PAGE.replace('位图验收', '我的版本'))
    await page.getByTestId('artifact-editor-save').click()
    const error = page.getByTestId('artifact-editor-error')
    await error.waitFor({ timeout: 10000 })
    expect(await error.textContent()).toContain('重新读取')
    // 面板还在，磁盘上仍是 Agent 的版本
    expect(await page.getByTestId('artifact-editor').isVisible()).toBe(true)
    const disk = fs.readFileSync(
      path.join(ctx.userData, 'artifacts', created.artifact.id, 'pages', 'index.html'),
      'utf8'
    )
    expect(disk).toContain('Agent 的版本')
    expect(disk).not.toContain('我的版本')
  }, 180000)

  it('Agent 可以把已有草图单独摆到画布上', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '待摆放', html }),
      PAGE
    )
    // 走真实 IPC：canvas:addArtifact 就是 artifact_place 的落点
    const first = await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '位置一' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    const second = await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '位置二', x: 1600, y: 40 }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    const nodes = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes).filter((node) => node.kind === 'artifact')
    }, project.id)
    // 同一份草图可以放多处，但节点里只存 id
    expect(nodes).toHaveLength(2)
    expect(new Set(nodes.map((node) => node.content.artifactId)).size).toBe(1)
    expect(nodes[1].x).toBe(1600)
  }, 120000)
})
