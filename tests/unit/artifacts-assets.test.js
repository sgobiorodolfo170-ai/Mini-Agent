import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const assets = require('../../electron/main/artifacts/assets')
const artifacts = require('../../electron/main/artifacts')

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)
const PAGE = '<!doctype html><html><body><h1>x</h1></body></html>'

let root

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-artifact-assets-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('草图素材：格式与安全', () => {
  it('接受 PNG，落在 assets/ 下并返回相对路径', () => {
    const result = assets.saveAsset({ dir: root, buffer: PNG_1PX, name: '封面 图.png' })
    expect(result.ok).toBe(true)
    expect(result.mime).toBe('image/png')
    expect(result.relative).toMatch(/^assets\/.+\.png$/)
    expect(fs.existsSync(path.join(root, result.relative))).toBe(true)
  })

  it('按字节嗅探：扩展名伪造被拒', () => {
    const result = assets.saveAsset({
      dir: root,
      buffer: Buffer.from('this is not an image'),
      name: 'fake.png'
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('只支持')
  })

  it('拒绝可执行 SVG（脚本或事件属性）', () => {
    const bad = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>')
    expect(assets.saveAsset({ dir: root, buffer: bad, name: 'a.svg' })).toMatchObject({
      ok: false
    })
    const ok = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>')
    expect(assets.saveAsset({ dir: root, buffer: ok, name: 'b.svg' }).ok).toBe(true)
  })

  it('拒绝空内容与超限文件', () => {
    expect(assets.saveAsset({ dir: root, buffer: Buffer.alloc(0) })).toMatchObject({ ok: false })
    const huge = Buffer.concat([PNG_1PX, Buffer.alloc(assets.MAX_ASSET_BYTES)])
    expect(assets.saveAsset({ dir: root, buffer: huge })).toMatchObject({ ok: false })
  })

  it('文件名由服务签发：路径分隔符不会逃出 assets/', () => {
    const result = assets.saveAsset({ dir: root, buffer: PNG_1PX, name: '../../evil.png' })
    expect(result.ok).toBe(true)
    expect(result.relative.startsWith('assets/')).toBe(true)
    expect(result.relative).not.toContain('..')
    // 真实落盘位置在 assets/ 内
    const files = fs.readdirSync(path.join(root, 'assets'))
    expect(files).toHaveLength(1)
  })

  it('同名不会覆盖：每次都是新文件', () => {
    const first = assets.saveAsset({ dir: root, buffer: PNG_1PX, name: 'a.png' })
    const second = assets.saveAsset({ dir: root, buffer: PNG_1PX, name: 'a.png' })
    expect(first.relative).not.toBe(second.relative)
    expect(fs.readdirSync(path.join(root, 'assets'))).toHaveLength(2)
  })
})

describe('草图素材：列表与删除', () => {
  it('列出已上传素材并带大小', () => {
    assets.saveAsset({ dir: root, buffer: PNG_1PX, name: 'a.png' })
    const list = assets.listAssets(root)
    expect(list).toHaveLength(1)
    expect(list[0].bytes).toBe(PNG_1PX.length)
    expect(list[0].relative).toBe(`assets/${list[0].name}`)
  })

  it('目录不存在时返回空数组，不抛错', () => {
    expect(assets.listAssets(path.join(root, 'nope'))).toEqual([])
  })

  it('删除只接受 assets/ 下的直接文件名', () => {
    const saved = assets.saveAsset({ dir: root, buffer: PNG_1PX, name: 'a.png' })
    expect(assets.removeAsset({ dir: root, name: saved.name })).toEqual({ ok: true })
    expect(assets.listAssets(root)).toEqual([])

    for (const bad of ['../a.png', 'sub/a.png', '..\\a.png', '']) {
      expect(assets.removeAsset({ dir: root, name: bad })).toMatchObject({ ok: false })
    }
  })

  it('删除不存在的素材给出可读原因', () => {
    expect(assets.removeAsset({ dir: root, name: 'missing.png' })).toMatchObject({ ok: false })
  })
})

describe('草图素材：服务层', () => {
  function service() {
    return artifacts.createArtifactService({ root })
  }

  it('未创建的草图不能上传素材', () => {
    const svc = service()
    expect(svc.addAsset('11111111-1111-1111-1111-111111111111', { buffer: PNG_1PX })).toMatchObject(
      { ok: false }
    )
  })

  it('上传后素材能被导出流程内联', () => {
    const svc = service()
    const created = svc.create({ title: '带素材', html: PAGE })
    const saved = svc.addAsset(created.artifact.id, { buffer: PNG_1PX, name: 'dot.png' })
    expect(saved.ok).toBe(true)
    svc.set(created.artifact.id, {
      html: PAGE.replace('</body>', `<img src="${saved.relative}" alt=""></body>`)
    })
    const exported = svc.exportHtml(created.artifact.id)
    expect(exported.ok).toBe(true)
    expect(exported.html).toContain('data:image/png;base64,')
    expect(exported.html).not.toContain('assets/')
  })

  it('删除素材后导出会因缺资源失败（strict）', () => {
    const svc = service()
    const created = svc.create({ title: '缺资源', html: PAGE })
    const saved = svc.addAsset(created.artifact.id, { buffer: PNG_1PX, name: 'dot.png' })
    svc.set(created.artifact.id, {
      html: PAGE.replace('</body>', `<img src="${saved.relative}"></body>`)
    })
    expect(svc.removeAsset(created.artifact.id, saved.name)).toEqual({ ok: true })
    const exported = svc.exportHtml(created.artifact.id)
    expect(exported.ok).toBe(false)
    expect(exported.reason).toContain('资源')
  })

  it('列表只返回当前草图的素材', () => {
    const svc = service()
    const one = svc.create({ title: 'A', html: PAGE })
    const two = svc.create({ title: 'B', html: PAGE })
    svc.addAsset(one.artifact.id, { buffer: PNG_1PX, name: 'a.png' })
    expect(svc.listAssets(one.artifact.id).assets).toHaveLength(1)
    expect(svc.listAssets(two.artifact.id).assets).toEqual([])
  })
})
