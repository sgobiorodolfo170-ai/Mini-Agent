import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const images = require('../../electron/main/canvas/images')
const canvas = require('../../electron/main/canvas')

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)

let root

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-images-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('画布图片存储', () => {
  it('接受 PNG data URL 并写入项目目录', () => {
    const result = images.saveImage({
      root,
      projectId: 'p1',
      dataUrl: `data:image/png;base64,${PNG_1PX.toString('base64')}`
    })
    expect(result.ok).toBe(true)
    expect(result.mime).toBe('image/png')
    const files = fs.readdirSync(path.join(root, 'p1'))
    expect(files).toHaveLength(1)
    expect(files[0].endsWith('.png')).toBe(true)
  })

  it('按字节嗅探格式，不信任声明的 MIME', () => {
    // 声明 png，实际是 jpeg 头
    const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8)])
    const result = images.saveImage({ root, projectId: 'p1', buffer: fake })
    expect(result.ok).toBe(true)
    expect(result.mime).toBe('image/jpeg')
  })

  it('拒绝非图片字节与超限内容', () => {
    expect(
      images.saveImage({ root, projectId: 'p1', buffer: Buffer.from('not an image') })
    ).toMatchObject({
      ok: false
    })
    expect(images.saveImage({ root, projectId: 'p1', buffer: Buffer.alloc(0) })).toMatchObject({
      ok: false
    })
    const huge = Buffer.concat([PNG_1PX, Buffer.alloc(images.MAX_IMAGE_BYTES + 10)])
    expect(images.saveImage({ root, projectId: 'p1', buffer: huge })).toMatchObject({ ok: false })
  })

  it('拒绝非 data URL 字符串', () => {
    expect(images.saveImage({ root, projectId: 'p1', dataUrl: 'http://x/y.png' })).toMatchObject({
      ok: false
    })
  })

  it('读回 data URL 能还原同一字节', () => {
    const saved = images.saveImage({ root, projectId: 'p1', buffer: PNG_1PX })
    const read = images.readImage({ root, projectId: 'p1', imageId: saved.imageId })
    expect(read.ok).toBe(true)
    expect(read.dataUrl).toBe(`data:image/png;base64,${PNG_1PX.toString('base64')}`)
  })

  it('跨项目读不到别人的图片', () => {
    const saved = images.saveImage({ root, projectId: 'p1', buffer: PNG_1PX })
    expect(images.readImage({ root, projectId: 'p2', imageId: saved.imageId })).toMatchObject({
      ok: false
    })
  })

  it('拒绝路径穿越的 imageId 与 projectId', () => {
    expect(images.readImage({ root, projectId: 'p1', imageId: '../../secret' })).toMatchObject({
      ok: false
    })
    expect(() => images.dirFor(root, '../escape')).not.toThrow()
    // 目录片段被白名单化，不会真的跳出 root
    const dir = images.dirFor(root, '../escape')
    expect(dir.startsWith(root)).toBe(true)
  })

  it('prune 只保留仍被引用的图片', () => {
    const keep = images.saveImage({ root, projectId: 'p1', buffer: PNG_1PX })
    const drop = images.saveImage({ root, projectId: 'p1', buffer: PNG_1PX })
    const removed = images.pruneImages({ root, projectId: 'p1', keepIds: [keep.imageId] })
    expect(removed).toBe(1)
    expect(images.readImage({ root, projectId: 'p1', imageId: keep.imageId }).ok).toBe(true)
    expect(images.readImage({ root, projectId: 'p1', imageId: drop.imageId }).ok).toBe(false)
  })
})

describe('图片节点', () => {
  it('按 640 上限等比缩放，并保留原始尺寸', () => {
    const doc = canvas.emptyDoc('d1')
    const node = canvas.createImageNode(doc, {
      imageId: 'img-1',
      name: '海报.png',
      width: 1920,
      height: 1080
    })
    expect(node.kind).toBe('image')
    expect(node.width).toBe(640)
    expect(node.height).toBe(360)
    expect(node.content.originalWidth).toBe(1920)
    expect(node.content.originalHeight).toBe(1080)
  })

  it('小图不放大', () => {
    const doc = canvas.emptyDoc('d1')
    const node = canvas.createImageNode(doc, { imageId: 'img-2', width: 120, height: 80 })
    expect(node.width).toBe(120)
    expect(node.height).toBe(80)
  })

  it('缺失尺寸时退回 640 方框', () => {
    const doc = canvas.emptyDoc('d1')
    const node = canvas.createImageNode(doc, { imageId: 'img-3' })
    expect(node.width).toBe(640)
    expect(node.height).toBe(640)
  })

  it('alt 可设置与清空', () => {
    const doc = canvas.emptyDoc('d1')
    const node = canvas.createImageNode(doc, { imageId: 'img-4', alt: '首页截图' })
    expect(node.content.alt).toBe('首页截图')
    const created = canvas.applyOps(doc, [{ type: 'create', node }]).doc
    const cleared = canvas.applyOp(created, { type: 'set-image-alt', id: node.id, alt: '' })
    expect(cleared.doc.nodes[node.id].content.alt).toBeUndefined()
  })
})
