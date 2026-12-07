import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const canvas = require('../../electron/main/canvas')

// 内存版 SQLite 替身：只实现 canvas 内核用到的 prepare/exec 表面。
function fakeDb() {
  const tables = { docs: new Map(), ops: [], registry: new Map() }
  return {
    tables,
    exec: vi.fn(),
    prepare(sql) {
      const text = sql.replace(/\s+/g, ' ').trim()
      if (text.startsWith('SELECT doc_id, project_id')) {
        return {
          get: (docId) => {
            const row = tables.docs.get(docId)
            return row ? { doc: JSON.stringify(row) } : undefined
          }
        }
      }
      if (text.startsWith('SELECT doc_id FROM canvas_registry')) {
        return {
          get: (projectId) =>
            tables.registry.has(projectId)
              ? { doc_id: tables.registry.get(projectId).docId }
              : undefined
        }
      }
      if (text.startsWith('SELECT view FROM canvas_registry')) {
        return {
          get: (projectId) =>
            tables.registry.has(projectId)
              ? { view: tables.registry.get(projectId).view }
              : undefined
        }
      }
      if (text.startsWith('INSERT INTO canvas_docs')) {
        return {
          run: (docId, projectId, revision, doc) => {
            tables.docs.set(docId, { ...JSON.parse(doc), projectId, revision })
          }
        }
      }
      if (text.startsWith('INSERT INTO canvas_registry')) {
        return {
          run: (projectId, docId, view) => {
            tables.registry.set(projectId, { docId, view })
          }
        }
      }
      if (text.startsWith('UPDATE canvas_registry')) {
        return {
          run: (view, projectId) => {
            const entry = tables.registry.get(projectId)
            if (entry) entry.view = view
          }
        }
      }
      if (text.startsWith('INSERT OR REPLACE INTO canvas_ops')) {
        return { run: (...args) => tables.ops.push(args) }
      }
      throw new Error(`未预期的 SQL: ${text.slice(0, 60)}`)
    }
  }
}

describe('画布内核：文档与操作', () => {
  let doc

  beforeEach(() => {
    doc = canvas.emptyDoc('doc-1')
    doc.projectId = 'p1'
  })

  it('空文档带一页可停留的页面', () => {
    expect(canvas.pagesOf(doc)).toHaveLength(1)
    expect(canvas.firstRestingPageId(doc)).toBe(canvas.pagesOf(doc)[0].id)
  })

  it('新建帧落在第一页并排到已有内容右侧', () => {
    const pageId = canvas.firstRestingPageId(doc)
    const first = canvas.createFrameNode(doc, {
      pageId,
      url: 'http://localhost:5173',
      name: '首页'
    })
    let applied = canvas.applyOps(doc, [{ type: 'create', node: first }])
    expect(applied.ok).toBe(true)
    const second = canvas.createFrameNode(applied.doc, {
      pageId,
      url: 'http://localhost:5173/about'
    })
    expect(second.x).toBeGreaterThan(first.x + first.width)
    expect(second.order).toBe(first.order + 1)
  })

  it('拒绝缺少 homeUrl 的帧与非法尺寸', () => {
    const pageId = canvas.firstRestingPageId(doc)
    const bad = { ...canvas.createFrameNode(doc, { pageId }), content: {} }
    expect(canvas.applyOp(doc, { type: 'create', node: bad }).ok).toBe(false)
    const node = canvas.createFrameNode(doc, { pageId })
    expect(
      canvas.applyOp(doc, { type: 'resize', id: node.id, x: 0, y: 0, width: 0, height: 10 }).ok
    ).toBe(false)
  })

  it('一批操作原子生效，任一失败则整批不写入', () => {
    const pageId = canvas.firstRestingPageId(doc)
    const node = canvas.createFrameNode(doc, { pageId })
    const refused = canvas.applyOps(doc, [
      { type: 'create', node },
      { type: 'move', id: 'no-such-node', x: 1, y: 1 }
    ])
    expect(refused.ok).toBe(false)
    expect(Object.keys(doc.nodes)).toHaveLength(0)
  })

  it('移动可撤销并还原原坐标', () => {
    const pageId = canvas.firstRestingPageId(doc)
    const node = canvas.createFrameNode(doc, { pageId })
    const created = canvas.applyOps(doc, [{ type: 'create', node }]).doc
    const moved = canvas.applyOps(created, [{ type: 'move', id: node.id, x: 120, y: 80 }])
    expect(moved.doc.nodes[node.id].x).toBe(120)
    const inverse = canvas.invertOp(moved.entries[0].prior, moved.entries[0].op)
    const back = canvas.applyOp(moved.doc, inverse)
    expect(back.ok).toBe(true)
    expect(back.doc.nodes[node.id].x).toBe(node.x)
  })

  it('删除节点后撤销可原样恢复', () => {
    const pageId = canvas.firstRestingPageId(doc)
    const node = canvas.createFrameNode(doc, { pageId })
    const created = canvas.applyOps(doc, [{ type: 'create', node }]).doc
    const removed = canvas.applyOps(created, [{ type: 'remove', id: node.id }])
    expect(Object.keys(removed.doc.nodes)).toHaveLength(0)
    const inverse = canvas.invertOp(removed.entries[0].prior, removed.entries[0].op)
    expect(inverse.type).toBe('create')
    expect(canvas.applyOp(removed.doc, inverse).doc.nodes[node.id]).toMatchObject({
      id: node.id,
      x: node.x
    })
  })

  it('页面约束：不能删除最后一页，也不能删除仍有内容的页', () => {
    const pageId = canvas.firstRestingPageId(doc)
    expect(canvas.applyOp(doc, { type: 'remove-page', pageId }).code).toBe('last-page')
    const second = canvas.createPage(doc, '第二页')
    const withTwo = canvas.applyOps(doc, [{ type: 'create-page', page: second }]).doc
    const node = canvas.createFrameNode(withTwo, { pageId })
    const withNode = canvas.applyOps(withTwo, [{ type: 'create', node }]).doc
    expect(canvas.applyOp(withNode, { type: 'remove-page', pageId }).code).toBe('page-not-empty')
  })

  it('分隔页不计入可停留页', () => {
    const second = canvas.createPage(doc, '---')
    const withTwo = canvas.applyOps(doc, [{ type: 'create-page', page: second }]).doc
    const pages = canvas.pagesOf(withTwo)
    const resting = pages.filter((page) => page.name.trim() !== '---')
    expect(resting).toHaveLength(1)
  })
})

describe('画布内核：持久化服务', () => {
  let db
  let service

  beforeEach(() => {
    db = fakeDb()
    service = canvas.createCanvasService({ db, broadcast: vi.fn() })
  })

  it('首次读取为项目建文档，再次读取返回同一文档', () => {
    const first = service.snapshot('p1')
    const second = service.snapshot('p1')
    expect(first.doc.docId).toBe(second.doc.docId)
    expect(first.doc.revision).toBe(0)
  })

  it('应用操作后 revision 递增且快照可回读', () => {
    const pageId = canvas.firstRestingPageId(service.snapshot('p1').doc)
    const node = canvas.createFrameNode(service.snapshot('p1').doc, { pageId })
    const result = service.apply('p1', [{ type: 'create', node }])
    expect(result.ok).toBe(true)
    expect(result.doc.revision).toBe(1)
    const reread = service.snapshot('p1')
    expect(reread.doc.nodes[node.id]).toBeDefined()
    expect(reread.canUndo).toBe(true)
  })

  it('撤销后重做回到同一状态', () => {
    const pageId = canvas.firstRestingPageId(service.snapshot('p1').doc)
    const node = canvas.createFrameNode(service.snapshot('p1').doc, { pageId })
    service.apply('p1', [{ type: 'create', node }])
    service.apply('p1', [{ type: 'move', id: node.id, x: 300, y: 200 }])
    const undone = service.undo('p1')
    expect(undone.ok).toBe(true)
    expect(undone.doc.nodes[node.id].x).toBe(node.x)
    const redone = service.redo('p1')
    expect(redone.doc.nodes[node.id].x).toBe(300)
  })

  it('新操作会清空重做栈', () => {
    const pageId = canvas.firstRestingPageId(service.snapshot('p1').doc)
    const node = canvas.createFrameNode(service.snapshot('p1').doc, { pageId })
    service.apply('p1', [{ type: 'create', node }])
    service.undo('p1')
    expect(service.snapshot('p1').canRedo).toBe(true)
    service.apply('p1', [{ type: 'create', node: { ...node, id: 'other' } }])
    expect(service.snapshot('p1').canRedo).toBe(false)
  })

  it('作者标记只接受 user/agent/system', () => {
    const pageId = canvas.firstRestingPageId(service.snapshot('p1').doc)
    const node = canvas.createFrameNode(service.snapshot('p1').doc, { pageId })
    expect(service.apply('p1', [{ type: 'create', node }], 'someone')).toMatchObject({ ok: false })
    expect(service.apply('p1', [{ type: 'create', node }], 'agent')).toMatchObject({ ok: true })
  })

  it('视图状态按项目保存并合并', () => {
    service.saveView('p1', { currentPageId: 'a', camera: { x: 1, y: 2, zoom: 0.5 } })
    const merged = service.saveView('p1', { currentPageId: 'b' })
    expect(merged.view).toMatchObject({ currentPageId: 'b', camera: { x: 1, y: 2, zoom: 0.5 } })
  })
})
