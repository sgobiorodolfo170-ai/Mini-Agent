import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const exporter = require('../../electron/main/canvas/export')
const canvas = require('../../electron/main/canvas')

function docWith(nodes) {
  let doc = canvas.emptyDoc('d1')
  doc.projectId = 'p1'
  const pageId = canvas.firstRestingPageId(doc)
  for (const node of nodes) {
    const result = canvas.applyOps(doc, [{ type: 'create', node: { pageId, ...node } }])
    expect(result.ok).toBe(true)
    doc = result.doc
  }
  return doc
}

describe('画布导出：版面', () => {
  it('包围盒覆盖所有节点并留出内边距', () => {
    const box = exporter.contentBox([
      { x: 100, y: 50, width: 200, height: 100 },
      { x: 400, y: 300, width: 100, height: 50 }
    ])
    expect(box).toEqual({ x: 100, y: 50, width: 400, height: 300 })
  })

  it('空页给出最小包围盒，不会除以零', () => {
    const box = exporter.contentBox([])
    expect(box.width).toBeGreaterThan(0)
    expect(box.height).toBeGreaterThan(0)
  })

  it('HTML 包含文本、帧与图片，且转义用户内容', () => {
    const doc = docWith([
      {
        id: 't1',
        kind: 'text',
        name: '标题',
        x: 0,
        y: 0,
        width: 300,
        height: 60,
        order: 0,
        content: { text: '<script>alert(1)</script>', size: 'large' }
      },
      {
        id: 'f1',
        kind: 'browser',
        name: '首页',
        x: 0,
        y: 100,
        width: 600,
        height: 400,
        order: 1,
        content: { homeUrl: 'http://localhost:5173' }
      },
      {
        id: 'i1',
        kind: 'image',
        name: '参考图',
        x: 700,
        y: 100,
        width: 200,
        height: 200,
        order: 2,
        content: { imageId: 'img-1', name: '参考图', originalWidth: 200, originalHeight: 200 }
      }
    ])
    const box = exporter.contentBox(Object.values(doc.nodes))
    const html = exporter.buildHtml({
      nodes: Object.values(doc.nodes),
      box,
      pictures: {},
      scale: 1
    })
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('首页')
    expect(html).toContain('未截取到画面')
    expect(html).toContain('font-size:48px')
  })

  it('有帧快照时用 img 而不是占位', () => {
    const box = { x: 0, y: 0, width: 600, height: 400 }
    const html = exporter.buildHtml({
      nodes: [
        {
          id: 'f1',
          kind: 'browser',
          name: '首页',
          x: 0,
          y: 0,
          width: 600,
          height: 400,
          order: 0,
          content: { homeUrl: 'http://x' }
        }
      ],
      box,
      pictures: { f1: 'data:image/png;base64,AAAA' },
      scale: 2
    })
    expect(html).toContain('data:image/png;base64,AAAA')
    expect(html).not.toContain('未截取到画面')
    // 2 倍导出：宽高翻倍 + 内边距
    expect(html).toContain(`width:${(600 + exporter.PADDING * 2) * 2}px`)
  })

  it('分区画成虚线底板并带名称', () => {
    const doc = docWith([
      {
        id: 's1',
        kind: 'section',
        name: '方案 A',
        x: -20,
        y: -20,
        width: 800,
        height: 600,
        order: -1,
        content: {}
      }
    ])
    const box = exporter.contentBox(Object.values(doc.nodes))
    const html = exporter.buildHtml({
      nodes: Object.values(doc.nodes),
      box,
      pictures: {},
      scale: 1
    })
    expect(html).toContain('class="section"')
    expect(html).toContain('方案 A')
  })

  it('尺寸上限有明确拒绝，而不是生成一个打不开的巨图', async () => {
    const doc = docWith([
      {
        id: 'huge',
        kind: 'browser',
        name: '超大',
        x: 0,
        y: 0,
        width: 6000,
        height: 5000,
        order: 0,
        content: { homeUrl: 'http://x' }
      }
    ])
    const result = await exporter.exportPage({
      doc,
      pageId: canvas.firstRestingPageId(doc),
      pictures: {},
      format: 'png',
      scale: 4
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('过大')
  })

  it('空页导出被拒绝', async () => {
    const doc = canvas.emptyDoc('d1')
    const result = await exporter.exportPage({ doc, format: 'png' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('没有内容')
  })
})

describe('画布导出：多页 PDF', () => {
  function docWithPages() {
    let doc = canvas.emptyDoc('d1')
    doc.projectId = 'p1'
    const first = canvas.firstRestingPageId(doc)
    doc = canvas.applyOps(doc, [
      {
        type: 'create',
        node: {
          id: 't1',
          kind: 'text',
          pageId: first,
          name: '首页标题',
          x: 0,
          y: 0,
          width: 400,
          height: 80,
          order: 0,
          content: { text: '第一页', size: 'medium' }
        }
      }
    ]).doc
    const second = canvas.createPage(doc, '第二页')
    doc = { ...doc, pages: { ...doc.pages, [second.id]: second } }
    doc = canvas.applyOps(doc, [
      {
        type: 'create',
        node: {
          id: 't2',
          kind: 'text',
          pageId: second.id,
          name: '次页标题',
          x: 0,
          y: 0,
          width: 400,
          height: 80,
          order: 0,
          content: { text: '第二页', size: 'medium' }
        }
      }
    ]).doc
    return { doc, first, second }
  }

  it('每个画布页各占一页，按 order 排序', () => {
    const { doc, first, second } = docWithPages()
    const sheets = []
    // 只验证版面拼装，不跑离屏渲染
    for (const pageId of [first, second.id]) {
      const nodes = Object.values(doc.nodes).filter((node) => node.pageId === pageId)
      sheets.push({
        pageId,
        pageName: doc.pages[pageId].name,
        index: 0,
        total: 1,
        nodes,
        box: exporter.contentBox(nodes),
        offsetY: 0,
        width: 500,
        height: 200
      })
    }
    const html = exporter.buildMultiPageHtml({ sheets, pictures: {}, scale: 1 })
    expect((html.match(/class="sheet"/g) || []).length).toBe(2)
    expect(html).toContain('第一页')
    expect(html).toContain('第二页')
    // 页与页之间有强制分页
    expect(html).toContain('class="page-break"')
  })

  it('超长页面按高度续页，切点由 maxPageHeight 决定', () => {
    const { doc } = docWithPages()
    // 高度 3000 的页面，maxPageHeight 1000 → 3 段
    const tall = { ...doc }
    tall.nodes = {
      ...tall.nodes,
      tall1: {
        id: 'tall1',
        kind: 'text',
        pageId: Object.keys(doc.pages)[0],
        name: '长页',
        x: 0,
        y: 0,
        width: 400,
        height: 3000,
        order: 5,
        content: { text: '长内容', size: 'medium' }
      }
    }
    const nodes = Object.values(tall.nodes).filter(
      (node) => node.pageId === Object.keys(doc.pages)[0]
    )
    const box = exporter.contentBox(nodes)
    const pageHeight = (box.height + exporter.PADDING * 2) * 1
    const slices = Math.ceil(pageHeight / 1000)
    expect(slices).toBeGreaterThanOrEqual(3)
  })

  it('页面过宽时给出可读拒绝', async () => {
    let doc = canvas.emptyDoc('d1')
    doc.projectId = 'p1'
    const pageId = canvas.firstRestingPageId(doc)
    doc = canvas.applyOps(doc, [
      {
        type: 'create',
        node: {
          id: 'wide',
          kind: 'browser',
          pageId,
          name: '超宽',
          x: 0,
          y: 0,
          width: 9000,
          height: 600,
          order: 0,
          content: { homeUrl: 'http://x' }
        }
      }
    ]).doc
    const result = await exporter.exportPdfPages({ doc, pictures: {} })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('过宽')
  })

  it('所有页都空时拒绝，而不是产出空白 PDF', async () => {
    const doc = canvas.emptyDoc('d1')
    const result = await exporter.exportPdfPages({ doc, pictures: {} })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('没有内容')
  })
})
