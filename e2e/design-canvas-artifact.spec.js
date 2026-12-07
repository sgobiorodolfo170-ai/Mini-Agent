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
<style>body{margin:0;font-family:system-ui;background:#fff}h1{padding:40px}</style></head>
<body><h1 id="hero">草图标题</h1></body></html>`

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-artifact-e2e-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '草图验收', path: dir }),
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

describe('Artifact 草图', () => {
  it('新建草图后出现在画布上，并以沙箱 iframe 渲染', async () => {
    await openCanvas()
    // 用指定内容建草图并放到画布：界面按钮走默认模板，这里要断言具体 HTML
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '首页草图', html }),
      PAGE
    )
    expect(created.ok).toBe(true)
    await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '首页草图' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )

    const node = page.locator('[data-testid="design-canvas-artifact"]').first()
    await node.waitFor({ timeout: 15000 })

    // 原生渲染：沙箱 iframe 存在且没有 allow-scripts
    const frame = page.locator('[data-testid^="design-canvas-artifact-frame-"]').first()
    await frame.waitFor({ timeout: 15000 })
    expect(await frame.getAttribute('sandbox')).toBe('')
    const srcdoc = await frame.getAttribute('srcdoc')
    expect(srcdoc).toContain('草图标题')

    // 文档里是一个 artifact 节点，且只存 id 与路径
    const nodeData = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes).find((item) => item.kind === 'artifact')
    }, project.id)
    expect(nodeData.content.artifactId).toMatch(/^[0-9a-f-]{36}$/)
    expect(nodeData.content.pagePath).toBe('pages/index.html')
    expect(JSON.stringify(nodeData)).not.toContain('<h1')
  }, 120000)

  it('改内容后画布上的草图跟着变', async () => {
    await openCanvas()
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '可编辑草图', html }),
      PAGE
    )
    await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '可编辑草图' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    await page.locator('[data-testid="design-canvas-artifact"]').first().waitFor({ timeout: 15000 })

    const artifactId = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes).find((item) => item.kind === 'artifact').content
        .artifactId
    }, project.id)

    const updated = await page.evaluate(
      async ({ id, html }) => window.api.artifact.set({ id, html }),
      { id: artifactId, html: PAGE.replace('草图标题', '改过之后') }
    )
    expect(updated.ok).toBe(true)

    // 主进程广播后，界面重新取内容
    await page.waitForFunction(
      (target) =>
        Array.from(
          document.querySelectorAll('[data-testid^="design-canvas-artifact-frame-"]')
        ).some((el) => (el.getAttribute('srcdoc') || '').includes(target)),
      '改过之后',
      { timeout: 15000 }
    )
  }, 120000)

  it('危险内容被拒绝，且不会覆盖已有内容', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '安全验收', html }),
      PAGE
    )
    expect(created.ok).toBe(true)

    const rejected = await page.evaluate(
      async ({ id, html }) => window.api.artifact.set({ id, html }),
      {
        id: created.artifact.id,
        html: PAGE.replace('</body>', '<script>alert(1)</script></body>')
      }
    )
    expect(rejected.ok).toBe(false)
    expect(rejected.reason).toContain('script')

    const still = await page.evaluate(
      async (id) => window.api.artifact.read(id),
      created.artifact.id
    )
    expect(still.artifact.html).not.toContain('<script>')
    expect(still.artifact.html).toContain('草图标题')
  }, 90000)

  it('外链资源同样被拒，草图必须自包含', async () => {
    const result = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '外链', html }),
      PAGE.replace('</body>', '<img src="https://example.com/a.png"></body>')
    )
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('外部')
  }, 90000)

  it('列表与删除：删掉后读不到', async () => {
    const one = await page.evaluate(
      async (html) => window.api.artifact.create({ title: 'A', html }),
      PAGE
    )
    const two = await page.evaluate(
      async (html) => window.api.artifact.create({ title: 'B', html }),
      PAGE
    )
    const listed = await page.evaluate(() => window.api.artifact.list())
    expect(listed.artifacts.length).toBeGreaterThanOrEqual(2)

    const removed = await page.evaluate(
      async (id) => window.api.artifact.remove(id),
      one.artifact.id
    )
    expect(removed.ok).toBe(true)
    const after = await page.evaluate(() => window.api.artifact.list())
    expect(after.artifacts.map((item) => item.id)).not.toContain(one.artifact.id)
    expect(after.artifacts.map((item) => item.id)).toContain(two.artifact.id)
  }, 90000)
})
