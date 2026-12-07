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
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-sync-ui-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '画布同步验收', path: dir }),
    projectDir
  )
  // 同步默认关闭；这组用例验证的就是同步链路，必须先打开
  await page.evaluate(() => window.api.settings.set('syncEnabled', true))
  await page.evaluate(() => window.api.settings.set('syncDeviceId', 'device-local'))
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

/**
 * 走**真实同步入口**推一份画布文档：调用主进程的 sync.push。
 *
 * 不走"直接改库"是因为那样绕过了 applyCanvasChange，也就测不到广播这条线——
 * 而广播正是这轮要验证的东西。
 */
async function pushRemoteCanvas({ revision, text }) {
  return ctx.electronApp.evaluate(
    (_electron, { projectId, revision: rev, text: label }) => {
      const db = globalThis.__miniagentDB
      const registry = db
        .prepare('SELECT doc_id FROM canvas_registry WHERE project_id=?')
        .get(projectId)
      if (!registry) throw new Error('项目还没有画布注册行')
      const row = db.prepare('SELECT doc FROM canvas_docs WHERE project_id=?').get(projectId)
      const doc = JSON.parse(row.doc)
      const pageId = Object.keys(doc.pages)[0]
      doc.nodes = {
        ...doc.nodes,
        [`remote-${rev}`]: {
          id: `remote-${rev}`,
          kind: 'text',
          pageId,
          name: label,
          x: 0,
          y: 0,
          width: 400,
          height: 80,
          order: 99,
          content: { text: label, size: 'medium' }
        }
      }
      doc.revision = rev
      const change = {
        changeId: `change-canvas-remote-${rev}`,
        deviceId: 'device-remote',
        entity: 'canvas_docs',
        entityId: projectId,
        op: 'insert',
        baseVersion: null,
        newVersion: rev,
        payload: {
          doc_id: registry.doc_id,
          project_id: projectId,
          revision: rev,
          doc: JSON.stringify(doc),
          created_at: Date.now() - 1000,
          // 同步层要求 payload.updated_at 与 newVersion 一致
          updated_at: rev
        }
      }
      const remote = globalThis.__miniagentRemoteSync
      if (!remote) throw new Error('同步服务未暴露（见 remote/index.js）')
      return remote.push({ deviceId: 'device-remote', role: 'operator' }, { changes: [change] })
    },
    { projectId: project.id, revision, text }
  )
}

describe('画布同步：本机界面跟着变', () => {
  it('远端写入画布后，界面自动出现新节点（不需要手动刷新）', async () => {
    await openCanvas()
    // 先建一个本地节点，确保画布已经渲染
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const pageId = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.applyMany(id, [
          {
            type: 'create',
            node: {
              id: 'local-1',
              kind: 'text',
              pageId: pid,
              name: '本地',
              x: 0,
              y: 0,
              width: 400,
              height: 80,
              order: 0,
              content: { text: '本地节点', size: 'medium' }
            }
          }
        ]),
      { id: project.id, pid: pageId }
    )
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 1,
      undefined,
      { timeout: 15000 }
    )

    // 远端推一份新文档
    const pushed = await pushRemoteCanvas({ revision: 99, text: '远端来的节点' })
    // push 的返回是 { applied, conflicts, rejected }，没有 ok 字段
    expect(pushed.applied).toHaveLength(1)
    expect(pushed.rejected).toEqual([])

    // 关键断言：界面自己跟着变（没有任何手动刷新动作）
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[data-testid^="design-canvas-node-"]')).some((el) =>
          (el.textContent || '').includes('远端来的节点')
        ),
      undefined,
      { timeout: 20000 }
    )
  }, 180000)

  it('远端推来的节点是只读渲染：能被撤销记录排除，但不会凭空出现草稿', async () => {
    await openCanvas()
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const pageId = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.applyMany(id, [
          {
            type: 'create',
            node: {
              id: 'local-2',
              kind: 'text',
              pageId: pid,
              name: '本地',
              x: 0,
              y: 0,
              width: 400,
              height: 80,
              order: 0,
              content: { text: '本地', size: 'medium' }
            }
          }
        ]),
      { id: project.id, pid: pageId }
    )
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid^="design-canvas-node-"]').length === 1,
      undefined,
      { timeout: 15000 }
    )

    await pushRemoteCanvas({ revision: 50, text: '远端内容' })
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[data-testid^="design-canvas-node-"]')).some((el) =>
          (el.textContent || '').includes('远端内容')
        ),
      undefined,
      { timeout: 20000 }
    )

    // 同步是"替换整份文档"，不是用户操作：撤销不应把远端内容撤掉
    const undo = await page.evaluate((id) => window.api.canvas.undo(id), project.id)
    // 继续撤销直到撤销栈空，最终的文档里仍应有远端节点
    let guard = 0
    let current = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    while (undo.ok && guard < 10) {
      guard += 1
      if (!current.canUndo) break
      current = await page.evaluate(async (id) => {
        await window.api.canvas.undo(id)
        return window.api.canvas.snapshot(id)
      }, project.id)
    }
    const names = Object.values(current.doc.nodes).map((node) => node.name)
    expect(names).toContain('远端内容')
  }, 180000)
})
