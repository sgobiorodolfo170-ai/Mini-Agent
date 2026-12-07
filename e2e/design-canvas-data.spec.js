import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '画布验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
  fs.rmSync(projectDir, { recursive: true, force: true })
})

describe('设计画布 IPC 与持久化', () => {
  it('首次读取为项目建文档，帧创建后可回读并跨重载保留', async () => {
    const first = await page.evaluate(async (id) => window.api.canvas.snapshot(id), project.id)
    expect(first.doc.pages).toBeTruthy()
    expect(Object.keys(first.doc.nodes)).toHaveLength(0)
    expect(first.canUndo).toBe(false)

    const pageId = Object.values(first.doc.pages)[0].id
    const nodeId = crypto.randomUUID()
    const applied = await page.evaluate(
      async ({ id, pageId: pid, nodeId: nid }) => {
        return window.api.canvas.apply(id, {
          type: 'create',
          node: {
            id: nid,
            kind: 'browser',
            pageId: pid,
            name: 'localhost:5173',
            x: 0,
            y: 0,
            width: 900,
            height: 620,
            order: 0,
            content: { homeUrl: 'http://localhost:5173' }
          }
        })
      },
      { id: project.id, pageId, nodeId }
    )
    expect(applied.ok).toBe(true)
    expect(applied.doc.revision).toBe(1)
    expect(applied.canUndo).toBe(true)

    // 重新读一次，模拟重新打开画布
    const reread = await page.evaluate(async (id) => window.api.canvas.snapshot(id), project.id)
    expect(reread.doc.nodes[nodeId]).toMatchObject({
      id: nodeId,
      kind: 'browser',
      content: { homeUrl: 'http://localhost:5173' }
    })

    // 撤销后节点消失，重做后回来
    const undone = await page.evaluate(async (id) => window.api.canvas.undo(id), project.id)
    expect(undone.ok).toBe(true)
    expect(undone.doc.nodes[nodeId]).toBeUndefined()
    const redone = await page.evaluate(async (id) => window.api.canvas.redo(id), project.id)
    expect(redone.ok).toBe(true)
    expect(redone.doc.nodes[nodeId]).toBeTruthy()
  })

  it('拒绝不存在的项目与非法操作，且不写入任何内容', async () => {
    const missing = await page.evaluate(async () => {
      try {
        await window.api.canvas.snapshot('no-such-project')
        return 'resolved'
      } catch (error) {
        return String(error.message || error)
      }
    })
    expect(missing).toContain('项目不存在')

    const snapshot = await page.evaluate(async (id) => window.api.canvas.snapshot(id), project.id)
    // 这一条只需要"有个已有文档"，不需要具体页 id
    expect(Object.keys(snapshot.doc.pages).length).toBeGreaterThan(0)
    const refused = await page.evaluate(
      async ({ id }) =>
        window.api.canvas.apply(id, {
          type: 'move',
          id: 'ghost',
          x: 10,
          y: 10
        }),
      { id: project.id }
    )
    expect(refused.ok).toBe(false)
    const after = await page.evaluate(async (id) => window.api.canvas.snapshot(id), project.id)
    expect(after.doc.revision).toBe(0)
  })

  it('视图状态（当前页 + 相机）跨读取保留', async () => {
    const snapshot = await page.evaluate(async (id) => window.api.canvas.snapshot(id), project.id)
    const pageId = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.saveView(id, { currentPageId: pid, camera: { x: 12, y: 34, zoom: 0.8 } }),
      { id: project.id, pid: pageId }
    )
    const reread = await page.evaluate(async (id) => window.api.canvas.snapshot(id), project.id)
    expect(reread.view.currentPageId).toBe(pageId)
    expect(reread.view.camera).toMatchObject({ x: 12, y: 34, zoom: 0.8 })
  })
})
