import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const canvas = require('../../electron/main/canvas')

function docWith(urls) {
  let doc = canvas.emptyDoc('d1')
  doc.projectId = 'p1'
  const pageId = canvas.firstRestingPageId(doc)
  urls.forEach((url, index) => {
    const result = canvas.applyOps(doc, [
      {
        type: 'create',
        node: {
          id: `n${index}`,
          kind: 'browser',
          pageId,
          name: url,
          x: index * 100,
          y: 0,
          width: 900,
          height: 620,
          order: index,
          content: { homeUrl: url }
        }
      }
    ])
    expect(result.ok).toBe(true)
    doc = result.doc
  })
  return doc
}

describe('端口跟随', () => {
  it('把 localhost 与 127.0.0.1 上旧端口的帧改到新端口，保留路径与查询', () => {
    const doc = docWith([
      'http://127.0.0.1:5173/',
      'http://localhost:5173/dashboard?tab=2',
      'https://example.com/'
    ])
    const ops = canvas.portFollowOps(doc, 5173, 5174)
    expect(ops).toHaveLength(2)
    const next = canvas.applyOps(doc, ops).doc
    expect(next.nodes.n0.content.homeUrl).toBe('http://127.0.0.1:5174/')
    expect(next.nodes.n1.content.homeUrl).toBe('http://localhost:5174/dashboard?tab=2')
    // 外链一个字节都不动
    expect(next.nodes.n2.content.homeUrl).toBe('https://example.com/')
  })

  it('只在端口真的不同时产生操作', () => {
    const doc = docWith(['http://127.0.0.1:5173/'])
    expect(canvas.portFollowOps(doc, 5173, 5173)).toEqual([])
    expect(canvas.portFollowOps(doc, null, 5174)).toEqual([])
    expect(canvas.portFollowOps(doc, 5173, 'x')).toEqual([])
  })

  it('不碰别的端口与别的站点', () => {
    const doc = docWith([
      'http://127.0.0.1:3000/',
      'http://127.0.0.1:5174/',
      'http://192.168.1.10:5173/',
      'https://localhost:5173/'
    ])
    const ops = canvas.portFollowOps(doc, 5173, 6000)
    // 只有 https://localhost:5173 命中（https 默认端口比较走显式分支）
    expect(ops.map((op) => op.id)).toEqual(['n3'])
    const next = canvas.applyOps(doc, ops).doc
    expect(next.nodes.n3.content.homeUrl).toBe('https://localhost:6000/')
  })

  it('忽略畸形地址与 about:blank', () => {
    const doc = docWith(['about:blank'])
    expect(canvas.portFollowOps(doc, 5173, 5174)).toEqual([])
  })

  it('跟随是可撤销的（回到旧端口）', () => {
    const doc = docWith(['http://127.0.0.1:5173/app'])
    const applied = canvas.applyOps(doc, canvas.portFollowOps(doc, 5173, 8080))
    expect(applied.ok).toBe(true)
    const inverse = canvas.invertOp(applied.entries[0].prior, applied.entries[0].op)
    const back = canvas.applyOp(applied.doc, inverse)
    expect(back.doc.nodes.n0.content.homeUrl).toBe('http://127.0.0.1:5173/app')
  })

  it('百分比编码的路径不会被破坏', () => {
    const doc = docWith(['http://127.0.0.1:5173/a%20b/中文?q=%E4%B8%AD'])
    const next = canvas.applyOps(doc, canvas.portFollowOps(doc, 5173, 5174)).doc
    expect(next.nodes.n0.content.homeUrl).toContain('5174')
    expect(next.nodes.n0.content.homeUrl).toContain('a%20b')
    expect(next.nodes.n0.content.homeUrl).toContain('q=%E4%B8%AD')
  })
})
