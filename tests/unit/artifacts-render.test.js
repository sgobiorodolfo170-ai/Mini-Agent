import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')

const artifacts = require('../../electron/main/artifacts')
const renderArtifact = require('../../electron/main/artifacts/render')
const canvasExport = require('../../electron/main/canvas/export')

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)

const PAGE =
  '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>缩略图</h1></body></html>'

let root
let originalElectron
let calls = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-artifact-render-'))
  calls = []
  originalElectron = require.cache[electronPath].exports
  require.cache[electronPath].exports = {
    ...originalElectron,
    // 拼接分块需要 nativeImage；单测里只要一个能返回 PNG 字节的壳
    nativeImage: {
      createFromBitmap: (buffer, size) => ({
        toPNG: () => Buffer.concat([PNG_1PX, Buffer.alloc(8)]),
        size
      })
    },
    BrowserWindow: class {
      constructor() {
        throw new Error('单测不该真的开窗口')
      }
    }
  }
})

afterEach(() => {
  require.cache[electronPath].exports = originalElectron
  fs.rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** 把离屏渲染换成固定字节：单测只验证调度、缓存与校验，不验证像素。 */
function stubRender(buffer = PNG_1PX) {
  return vi.spyOn(canvasExport, 'render').mockImplementation(async (options) => {
    calls.push(options)
    return { ok: true, buffer }
  })
}

function service() {
  return artifacts.createArtifactService({ root })
}

describe('缩略图', () => {
  it('渲染成 PNG data URL，并带上 updatedAt', async () => {
    stubRender()
    const svc = service()
    const created = svc.create({ title: '图', html: PAGE, width: 1440, height: 900 })
    const result = await svc.thumbnail(created.artifact.id)
    expect(result.ok).toBe(true)
    expect(result.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(result.updatedAt).toBe(created.artifact.updatedAt)
    expect(result.cached).toBe(false)
  })

  it('同一版本第二次取用缓存，不再渲染', async () => {
    const spy = stubRender()
    const svc = service()
    const created = svc.create({ title: '图', html: PAGE })
    await svc.thumbnail(created.artifact.id)
    const first = spy.mock.calls.length
    const again = await svc.thumbnail(created.artifact.id)
    expect(again.cached).toBe(true)
    expect(spy.mock.calls.length).toBe(first)
  })

  it('内容改动后缓存失效（不会一直显示旧图）', async () => {
    const spy = stubRender()
    const svc = service()
    const created = svc.create({ title: '图', html: PAGE })
    await svc.thumbnail(created.artifact.id)
    const before = spy.mock.calls.length
    svc.set(created.artifact.id, { html: PAGE.replace('缩略图', '改过'), title: '改过' })
    const refreshed = await svc.thumbnail(created.artifact.id)
    expect(refreshed.cached).toBe(false)
    expect(spy.mock.calls.length).toBe(before + 1)
  })

  it('缩略图目录落在草图自己的目录下，删除草图时一并消失', async () => {
    stubRender()
    const svc = service()
    const created = svc.create({ title: '图', html: PAGE })
    await svc.thumbnail(created.artifact.id)
    const thumbs = path.join(root, created.artifact.id, 'thumbs')
    expect(fs.existsSync(thumbs)).toBe(true)
    svc.remove(created.artifact.id)
    expect(fs.existsSync(thumbs)).toBe(false)
  })

  it('草图不存在时直接返回失败，不调渲染器', async () => {
    const spy = stubRender()
    const svc = service()
    const result = await svc.thumbnail('11111111-1111-1111-1111-111111111111')
    expect(result.ok).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('位图导出', () => {
  it('PNG 默认 2 倍，PDF 默认 1 倍，并拒绝超限尺寸', async () => {
    stubRender()
    const svc = service()
    const created = svc.create({ title: '图', html: PAGE, width: 1200, height: 800 })
    const png = await svc.exportImage(created.artifact.id, { format: 'png' })
    expect(png.ok).toBe(true)
    expect(png.ext).toBe('png')
    expect(png.width).toBe(2400)
    expect(png.height).toBe(1600)
    const pdf = await svc.exportImage(created.artifact.id, { format: 'pdf' })
    expect(pdf.ok).toBe(true)
    expect(pdf.ext).toBe('pdf')
    expect(pdf.width).toBe(1200)
  })

  it('尺寸超过 8000px 时给出可读拒绝，而不是渲染出一张打不开的图', async () => {
    stubRender()
    const svc = service()
    const created = svc.create({ title: '超大', html: PAGE, width: 4000, height: 4000 })
    const result = await svc.exportImage(created.artifact.id, { format: 'png', scale: 3 })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('过大')
  })

  it('位图导出同样受隐私闸约束', async () => {
    const spy = stubRender()
    const svc = service()
    const created = svc.create({
      title: '带路径',
      html: PAGE.replace('</body>', '<p>C:\\work\\secret\\a.html</p></body>')
    })
    const blocked = await svc.exportImage(created.artifact.id, { format: 'png' })
    expect(blocked.ok).toBe(false)
    expect(blocked.privacy.map((issue) => issue.rule)).toContain('machine-path')
    expect(spy).not.toHaveBeenCalled()

    const forced = await svc.exportImage(created.artifact.id, {
      format: 'png',
      allowSensitive: true
    })
    expect(forced.ok).toBe(true)
  })

  it('渲染前会把资源内联，离屏窗口只看到 data URI', async () => {
    const spy = stubRender()
    const svc = service()
    const created = svc.create({ title: '带图', html: PAGE })
    const dir = path.join(root, created.artifact.id)
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'assets', 'dot.png'), PNG_1PX)
    svc.set(created.artifact.id, {
      html: PAGE.replace('</body>', '<img src="assets/dot.png"></body>')
    })
    const result = await svc.exportImage(created.artifact.id, { format: 'png' })
    expect(result.ok).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
    const html = calls[calls.length - 1].html
    expect(html).toContain('data:image/png;base64,')
    expect(html).not.toContain('assets/dot.png')
    void spy
  })

  it('缺资源时拒绝导出（strict），不产出一张缺图的成品', async () => {
    stubRender()
    const svc = service()
    const created = svc.create({ title: '缺图', html: PAGE })
    svc.set(created.artifact.id, {
      html: PAGE.replace('</body>', '<img src="assets/none.png"></body>')
    })
    const result = await svc.exportImage(created.artifact.id, { format: 'png' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('资源')
  })
})

describe('renderArtifact 边界', () => {
  it('缺 head 时会补一层 html/body', async () => {
    stubRender()
    const result = await renderArtifact.renderArtifact({
      dir: root,
      html: '<h1>片段</h1>',
      width: 100,
      height: 100,
      outWidth: 100,
      outHeight: 100
    })
    expect(result.ok).toBe(true)
    const html = calls[calls.length - 1].html
    expect(html).toContain('<html>')
    expect(html).toContain('viewport')
  })

  it('内联后的内容不通过检查时拒绝', async () => {
    stubRender()
    const result = await renderArtifact.renderArtifact({
      dir: root,
      html: '<h1>ok</h1><script>x</script>',
      width: 100,
      height: 100,
      outWidth: 100,
      outHeight: 100
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('检查')
  })

  it('尺寸为 0 时按 1 处理，不会产出空图', async () => {
    stubRender()
    const result = await renderArtifact.renderArtifact({
      dir: root,
      html: '<h1>x</h1>',
      width: 0,
      height: 0,
      outWidth: 0,
      outHeight: 0
    })
    expect(result.ok).toBe(true)
    expect(calls[calls.length - 1].width).toBe(1)
    expect(calls[calls.length - 1].height).toBe(1)
  })
})
