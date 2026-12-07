import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const canvas = require('../../electron/main/canvas')

function seed() {
  let doc = canvas.emptyDoc('d1')
  doc.projectId = 'p1'
  const pageA = canvas.firstRestingPageId(doc)
  const pageB = canvas.createPage(doc, '第二页')
  doc = canvas.applyOps(doc, [{ type: 'create-page', page: pageB }]).doc
  for (const [index, id] of ['a', 'b'].entries()) {
    doc = canvas.applyOps(doc, [
      {
        type: 'create',
        node: {
          id,
          kind: 'text',
          pageId: pageA,
          name: id,
          x: index * 100,
          y: 20,
          width: 200,
          height: 60,
          order: index,
          content: { text: id, size: 'medium' }
        }
      }
    ]).doc
  }
  return { doc, pageA, pageB: pageB.id }
}

describe('批量复制', () => {
  it('副本换新 id、偏移 40px、层级接在最高之后', () => {
    const { doc } = seed()
    const plan = canvas.duplicateOps(doc, ['a', 'b'])
    expect(plan.ok).toBe(true)
    const ids = plan.minted.map((node) => node.id)
    expect(new Set(ids).size).toBe(2)
    expect(ids).not.toContain('a')
    const next = canvas.applyOps(doc, plan.ops).doc
    const copies = ids.map((id) => next.nodes[id])
    expect(copies[0].x).toBe(doc.nodes.a.x + 40)
    expect(copies[0].y).toBe(doc.nodes.a.y + 40)
    expect(Math.min(...copies.map((node) => node.order))).toBeGreaterThan(
      Math.max(doc.nodes.a.order, doc.nodes.b.order)
    )
    // 原节点一个都没变
    expect(next.nodes.a.x).toBe(doc.nodes.a.x)
    expect(Object.keys(next.nodes)).toHaveLength(4)
  })

  it('跨页复制会把副本放到目标页', () => {
    const { doc, pageB } = seed()
    const plan = canvas.duplicateOps(doc, ['a'], { targetPageId: pageB })
    expect(plan.ok).toBe(true)
    const next = canvas.applyOps(doc, plan.ops).doc
    expect(next.nodes[plan.minted[0].id].pageId).toBe(pageB)
    // 原节点仍在原页
    expect(next.nodes.a.pageId).not.toBe(pageB)
  })

  it('分区不复制；全是分区时明确拒绝', () => {
    const { doc, pageA } = seed()
    const withSection = canvas.applyOps(doc, [
      {
        type: 'create',
        node: {
          id: 'sec',
          kind: 'section',
          pageId: pageA,
          name: '分区',
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          order: -1,
          content: {}
        }
      }
    ]).doc
    const mixed = canvas.duplicateOps(withSection, ['sec', 'a'])
    expect(mixed.ok).toBe(true)
    expect(mixed.ops).toHaveLength(1)
    expect(canvas.duplicateOps(withSection, ['sec'])).toMatchObject({ ok: false })
  })

  it('拒绝不存在的对象与不存在的目标页', () => {
    const { doc } = seed()
    expect(canvas.duplicateOps(doc, ['ghost'])).toMatchObject({ ok: false })
    expect(canvas.duplicateOps(doc, ['a', 'ghost']).reason).toContain('ghost')
    expect(canvas.duplicateOps(doc, ['a'], { targetPageId: 'nope' })).toMatchObject({ ok: false })
  })

  it('副本是深拷贝：改副本不会影响原对象', () => {
    const { doc } = seed()
    const plan = canvas.duplicateOps(doc, ['a'])
    const next = canvas.applyOps(doc, plan.ops).doc
    const copyId = plan.minted[0].id
    expect(next.nodes[copyId].content).not.toBe(next.nodes.a.content)
    const edited = canvas.applyOps(next, [
      { type: 'set-text', id: copyId, text: '改过的', width: 200, height: 60 }
    ]).doc
    expect(edited.nodes.a.content.text).toBe('a')
    expect(edited.nodes[copyId].content.text).toBe('改过的')
  })

  it('空列表与非法偏移都能安全处理', () => {
    const { doc } = seed()
    expect(canvas.duplicateOps(doc, [])).toMatchObject({ ok: false })
    const plan = canvas.duplicateOps(doc, ['a'], { offsetX: 'x', offsetY: undefined })
    expect(plan.ok).toBe(true)
    // 非法偏移退回默认 40
    expect(plan.minted[0].x).toBe(doc.nodes.a.x + 40)
  })
})

describe('重命名与删除经 op 层', () => {
  it('重命名只改 name，不动内容', () => {
    const { doc } = seed()
    const next = canvas.applyOps(doc, [{ type: 'rename', id: 'a', name: '新标题' }]).doc
    expect(next.nodes.a.name).toBe('新标题')
    expect(next.nodes.a.content.text).toBe('a')
  })

  it('空名被拒绝', () => {
    const { doc } = seed()
    expect(canvas.applyOp(doc, { type: 'rename', id: 'a', name: '   ' })).toMatchObject({
      ok: false
    })
  })

  it('删除后撤销能恢复原对象', () => {
    const { doc } = seed()
    const removed = canvas.applyOps(doc, [{ type: 'remove', id: 'a' }])
    expect(removed.doc.nodes.a).toBeUndefined()
    const inverse = canvas.invertOp(removed.entries[0].prior, removed.entries[0].op)
    expect(canvas.applyOp(removed.doc, inverse).doc.nodes.a).toMatchObject({ id: 'a', name: 'a' })
  })
})
