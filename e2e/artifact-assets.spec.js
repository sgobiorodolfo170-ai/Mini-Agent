import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project
let assetDir

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>素材</title></head>
<body><h1>素材验收</h1></body></html>`

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-asset-e2e-'))
  assetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-asset-src-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '素材验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
  for (const dir of [projectDir, assetDir]) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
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

describe('草图素材：上传与引用', () => {
  it('从面板上传真实 PNG，落到 assets/ 并能被导出内联', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '带素材', html }),
      PAGE
    )
    await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '带素材' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    await openCanvas()
    await page.locator('[data-testid="design-canvas-artifact"]').first().waitFor({ timeout: 15000 })
    await page.locator('[data-testid="design-canvas-artifact"]').first().dblclick()
    await page.getByTestId('artifact-editor').waitFor({ timeout: 10000 })

    // 真实文件选择：Playwright 的 filechooser 能接住动态创建的 input
    const source = path.join(assetDir, '封面 图.png')
    fs.writeFileSync(source, PNG_1PX)
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 10000 })
    await page.getByTestId('artifact-asset-add').click()
    const chooser = await chooserPromise
    await chooser.setFiles(source)

    // 列表里出现（文件名由服务签发，按前缀匹配）
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[data-testid^="artifact-asset-"]')).some((el) =>
          /assets\/.+\.png/.test(el.textContent || '')
        ),
      undefined,
      { timeout: 15000 }
    )

    // 磁盘上真的多了一个 PNG
    const assetsPath = path.join(ctx.userData, 'artifacts', created.artifact.id, 'assets')
    const files = fs.readdirSync(assetsPath)
    expect(files).toHaveLength(1)
    expect(files[0].endsWith('.png')).toBe(true)
    expect(fs.readFileSync(path.join(assetsPath, files[0])).equals(PNG_1PX)).toBe(true)

    // 插入引用拿到路径 → 真正写进正文 → 保存 → 导出能内联
    await page.getByTestId(`artifact-asset-insert-${files[0]}`).click()
    const sourceText = await page.getByTestId('artifact-editor-source').inputValue()
    expect(sourceText).toContain(`assets/${files[0]}`)
    await page
      .getByTestId('artifact-editor-source')
      .fill(PAGE.replace('</body>', `<img id="pic" src="assets/${files[0]}" alt=""></body>`))
    await page.getByTestId('artifact-editor-save').click()
    await page.getByTestId('artifact-editor').waitFor({ state: 'detached', timeout: 10000 })

    // 不在渲染层断言大 HTML：导出件可能有几 MB，经 IPC 回传会失真。
    // 走真实导出（打桩保存框）再读文件，断言的是最终产物。
    const target = path.join(assetDir, 'asset-export.html')
    await ctx.electronApp.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
    }, target)
    const result = await page.evaluate(
      async (id) => window.api.artifact.exportHtml({ id }),
      created.artifact.id
    )
    expect(result.ok).toBe(true)
    // artifact:export 返回的是"写盘结果"（path/bytes），不是 HTML 正文
    expect(result.path).toBe(target)
    const written = fs.readFileSync(target, 'utf8')
    expect(written).toContain('data:image/png;base64,')
    expect(written).not.toContain(`assets/${files[0]}`)
  }, 180000)

  it('拒绝伪造扩展名的文件，并给出可读原因', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '坏素材', html }),
      PAGE
    )
    const fake = path.join(assetDir, 'fake.png')
    fs.writeFileSync(fake, 'this is definitely not an image')

    const result = await page.evaluate(
      async ({ id, dataUrl, name }) => window.api.artifact.addAsset({ id, dataUrl, name }),
      {
        id: created.artifact.id,
        dataUrl: `data:image/png;base64,${Buffer.from('not an image').toString('base64')}`,
        name: 'fake.png'
      }
    )
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('只支持')
    const listed = await page.evaluate(
      async (id) => window.api.artifact.listAssets(id),
      created.artifact.id
    )
    expect(listed.assets).toEqual([])
  }, 120000)

  it('删除素材后它从列表消失，磁盘上也真的没了', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '删素材', html }),
      PAGE
    )
    const saved = await page.evaluate(
      async ({ id, dataUrl }) => window.api.artifact.addAsset({ id, dataUrl, name: 'dot.png' }),
      {
        id: created.artifact.id,
        dataUrl: `data:image/png;base64,${PNG_1PX.toString('base64')}`
      }
    )
    expect(saved.ok).toBe(true)
    const before = await page.evaluate(
      async (id) => window.api.artifact.listAssets(id),
      created.artifact.id
    )
    expect(before.assets).toHaveLength(1)

    const removed = await page.evaluate(
      async ({ id, name }) => window.api.artifact.removeAsset({ id, name }),
      { id: created.artifact.id, name: saved.name }
    )
    expect(removed).toEqual({ ok: true })
    const after = await page.evaluate(
      async (id) => window.api.artifact.listAssets(id),
      created.artifact.id
    )
    expect(after.assets).toEqual([])
    expect(
      fs.existsSync(path.join(ctx.userData, 'artifacts', created.artifact.id, 'assets', saved.name))
    ).toBe(false)
  }, 120000)
})
