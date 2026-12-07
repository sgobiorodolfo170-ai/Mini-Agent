import { beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const canvas = require('../../electron/main/canvas')

function pageWith(ids) {
  let doc = canvas.emptyDoc('d1')
  doc.projectId = 'p1'
  const pageId = canvas.firstRestingPageId(doc)
  for (const [index, id] of ids.entries()) {
    const node = {
      id,
      kind: 'text',
      pageId,
      name: id,
      x: index * 100,
      y: 0,
      width: 80,
      height: 40,
      order: index,
      content: { text: id, size: 'medium' }
    }
    const result = canvas.applyOps(doc, [{ type: 'create', node }])
    expect(result.ok).toBe(true)
    doc = result.doc
  }
  return doc
}

describe('层级调整', () => {
  let doc

  beforeEach(() => {
    doc = pageWith(['a', 'b', 'c'])
  })

  it('置顶把 order 抬到最高', () => {
    const plan = canvas.stackOps(doc, 'a', 'front')
    expect(plan.ok).toBe(true)
    const next = canvas.applyOps(doc, plan.ops).doc
    const orders = ['a', 'b', 'c'].map((id) => next.nodes[id].order)
    expect(Math.max(...orders)).toBe(next.nodes.a.order)
  })

  it('置底把 order 压到最低', () => {
    const plan = canvas.stackOps(doc, 'c', 'back')
    expect(plan.ok).toBe(true)
    const next = canvas.applyOps(doc, plan.ops).doc
    const orders = ['a', 'b', 'c'].map((id) => next.nodes[id].order)
    expect(Math.min(...orders)).toBe(next.nodes.c.order)
  })

  it('上移一步越过紧邻的上一个节点', () => {
    const plan = canvas.stackOps(doc, 'b', 'forward')
    expect(plan.ok).toBe(true)
    const order = plan.ops[0].order
    // b 原本在中间，前移一个位置后应高于 c
    expect(order).toBeGreaterThan(doc.nodes.c.order)
  })

  it('中间位置取相邻两点的中点，不重排整页', () => {
    const four = pageWith(['a', 'b', 'c', 'd'])
    // c 往后移一步：应落在 b 与 a 之间，而不是改成 0/1/2/3
    const plan = canvas.stackOps(four, 'c', 'backward')
    expect(plan.ok).toBe(true)
    const order = plan.ops[0].order
    expect(order).toBeLessThan(four.nodes.b.order)
    expect(order).toBeGreaterThan(four.nodes.a.order)
    // 其他节点的 order 一个都没动
    const next = canvas.applyOps(four, plan.ops).doc
    for (const id of ['a', 'b', 'd']) expect(next.nodes[id].order).toBe(four.nodes[id].order)
  })

  it('已在最上层/最下层时明确拒绝，而不是静默无操作', () => {
    expect(canvas.stackOps(doc, 'c', 'front')).toMatchObject({ ok: false })
    expect(canvas.stackOps(doc, 'c', 'front').reason).toContain('最上层')
    expect(canvas.stackOps(doc, 'a', 'back')).toMatchObject({ ok: false })
    expect(canvas.stackOps(doc, 'a', 'back').reason).toContain('最下层')
  })

  it('拒绝不存在的节点与非法位置', () => {
    expect(canvas.stackOps(doc, 'ghost', 'front')).toMatchObject({ ok: false })
    expect(canvas.stackOps(doc, 'a', 'sideways')).toMatchObject({ ok: false })
  })

  it('分区不能被调整层级', () => {
    const pageId = canvas.firstRestingPageId(doc)
    const section = {
      id: 'sec',
      kind: 'section',
      pageId,
      name: '分区',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      order: -1,
      content: {}
    }
    const withSection = canvas.applyOps(doc, [{ type: 'create', node: section }]).doc
    expect(canvas.stackOps(withSection, 'sec', 'front')).toMatchObject({ ok: false })
  })

  it('只看同页节点的层级', () => {
    const second = canvas.createPage(doc, '第二页')
    const withTwo = canvas.applyOps(doc, [{ type: 'create-page', page: second }]).doc
    const other = {
      id: 'z',
      kind: 'text',
      pageId: second.id,
      name: 'z',
      x: 0,
      y: 0,
      width: 80,
      height: 40,
      order: 99,
      content: { text: 'z', size: 'medium' }
    }
    const both = canvas.applyOps(withTwo, [{ type: 'create', node: other }]).doc
    // a 在第一页最底，置顶后仍应低于第一页其他节点，且不受第二页 order=99 影响
    const plan = canvas.stackOps(both, 'a', 'front')
    const next = canvas.applyOps(both, plan.ops).doc
    expect(next.nodes.a.order).toBeGreaterThan(next.nodes.b.order)
    expect(next.nodes.a.order).toBeLessThan(99)
  })
})
