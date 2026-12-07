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

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-artifact-export-e2e-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '草图导出验收', path: dir }),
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

/** 系统保存对话框打桩：只返回目标路径，不弹窗。 */
async function stubSave(file) {
  await ctx.electronApp.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
  }, file)
}

/** 草图的资源目录：主进程按 userData/artifacts/<id>/ 落盘。 */
function artifactDir(id) {
  return path.join(ctx.userData, 'artifacts', id)
}

describe('草图导出为单文件 HTML', () => {
  it('导出件自包含，能在离屏窗口里离线打开并显示图片', async () => {
    await openCanvas()
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '导出验收', html }),
      PAGE
    )
    expect(created.ok).toBe(true)
    fs.mkdirSync(path.join(artifactDir(created.artifact.id), 'assets'), { recursive: true })
    fs.writeFileSync(path.join(artifactDir(created.artifact.id), 'assets', 'dot.png'), PNG_1PX)
    const updated = await page.evaluate(
      async ({ id, html }) => window.api.artifact.set({ id, html }),
      {
        id: created.artifact.id,
        html: PAGE.replace(
          '</body>',
          '<img id="pic" src="assets/dot.png" alt=""><p>导出正文</p></body>'
        )
      }
    )
    expect(updated.ok).toBe(true)

    const target = path.join(projectDir, 'artifact-export.html')
    await stubSave(target)
    const result = await page.evaluate(
      async (id) => window.api.artifact.exportHtml({ id }),
      created.artifact.id
    )
    expect(result.ok).toBe(true)
    expect(result.path).toBe(target)
    expect(result.stats.assets).toBeGreaterThanOrEqual(1)

    // 文件本身：真实字节、自包含
    const html = fs.readFileSync(target, 'utf8')
    expect(html.toLowerCase()).toContain('<!doctype html')
    expect(html).toContain('data:image/png;base64,')
    expect(html).toContain('导出正文')
    expect(html).not.toContain('assets/dot.png')
    expect(html).not.toContain('http://')
    expect(html).not.toContain('https://')

    // 离线打开：用主进程的离屏窗口加载文件，并记录所有网络请求
    const opened = await ctx.electronApp.evaluate(async ({ BrowserWindow }, file) => {
      const win = new BrowserWindow({
        show: false,
        webPreferences: {
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          partition: 'artifact-export-verify'
        }
      })
      const requests = []
      win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        requests.push(details.url)
        callback({ cancel: false })
      })
      await win.loadFile(file)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const state = await win.webContents.executeJavaScript(
        '({text: document.body.innerText, width: (document.getElementById("pic") || {}).naturalWidth || 0})'
      )
      win.destroy()
      return { state, requests }
    }, target)
    expect(opened.state.text).toContain('导出正文')
    // 图片真的解码成功：data URI 有效，而不是一个坏链接
    expect(opened.state.width).toBe(1)
    // 没有一条外部请求：证明它离线可打开
    const external = opened.requests.filter(
      (url) => !url.startsWith('file:') && !url.startsWith('data:') && !url.startsWith('devtools:')
    )
    expect(external).toEqual([])
  }, 180000)

  it('含本机路径的草图被拦下；确认后才导出', async () => {
    await openCanvas()
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '带本机信息', html }),
      PAGE.replace('</body>', '<p>D:\\work\\mini\\private.html</p></body>')
    )
    expect(created.ok).toBe(true)
    const target = path.join(projectDir, 'risky.html')
    await stubSave(target)

    const blocked = await page.evaluate(
      async (id) => window.api.artifact.exportHtml({ id }),
      created.artifact.id
    )
    expect(blocked.ok).toBe(false)
    expect(blocked.privacy.map((issue) => issue.rule)).toContain('machine-path')
    expect(fs.existsSync(target)).toBe(false)

    const forced = await page.evaluate(
      async (id) => window.api.artifact.exportHtml({ id, allowSensitive: true }),
      created.artifact.id
    )
    expect(forced.ok).toBe(true)
    expect(forced.warnings.length).toBeGreaterThan(0)
    expect(fs.readFileSync(target, 'utf8')).toContain('private.html')
  }, 120000)

  it('选中草图后能从节点上导出，文件真实落盘', async () => {
    await openCanvas()
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '界面导出', html }),
      PAGE
    )
    const placed = await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '界面导出' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    expect(placed.ok).toBe(true)
    await page.locator('[data-testid="design-canvas-artifact"]').first().waitFor({ timeout: 15000 })

    await page.locator('[data-testid="canvas-artifact-select-shield"]').first().click()
    const target = path.join(projectDir, 'from-ui.html')
    await stubSave(target)
    const button = page.getByTestId(`canvas-artifact-export-${placed.node.id}`)
    await button.waitFor({ timeout: 10000 })
    await button.click()

    const deadline = Date.now() + 15000
    while (Date.now() < deadline && !fs.existsSync(target)) {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    expect(fs.existsSync(target)).toBe(true)
    expect(fs.readFileSync(target, 'utf8')).toContain('草图标题')
  }, 150000)

  it('渲染不出来的草图给出可读原因，而不是一直显示加载中', async () => {
    const created = await page.evaluate(
      async (html) => window.api.artifact.create({ title: '会被改坏', html }),
      PAGE
    )
    const placed = await page.evaluate(
      async ({ projectId, artifactId }) =>
        window.api.canvas.addArtifact({ projectId, artifactId, name: '会被改坏' }),
      { projectId: project.id, artifactId: created.artifact.id }
    )
    // 绕过服务直接改盘：模拟"文件被手工换成危险内容"。放在打开画布之前，
    // 首次渲染就会失败，不依赖任何刷新广播。
    fs.writeFileSync(
      path.join(artifactDir(created.artifact.id), 'pages', 'index.html'),
      PAGE.replace('</body>', '<script>evil()</script></body>')
    )

    await openCanvas()
    const error = page.getByTestId(`design-canvas-artifact-error-${placed.node.id}`)
    await error.waitFor({ timeout: 15000 })
    // 显示的是具体规则与行号，不是笼统的"加载失败"；行号按文件里的真实位置算
    const expectedLine = PAGE.replace('</body>', '<script>evil()</script></body>')
      .slice(0, PAGE.indexOf('</body>'))
      .split('\n').length
    const text = await error.textContent()
    expect(text).toContain('script')
    expect(text).toContain(`第 ${expectedLine} 行`)
  }, 120000)
})
