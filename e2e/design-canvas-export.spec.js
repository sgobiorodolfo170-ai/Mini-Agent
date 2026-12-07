import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PDF_SIGNATURE = Buffer.from('%PDF')

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-export-e2e-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '导出验收', path: dir }),
    projectDir
  )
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

async function seedPage() {
  const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
  const pageId = Object.values(snapshot.doc.pages)[0].id
  await page.evaluate(
    async ({ id, pid }) =>
      window.api.canvas.apply(id, [
        {
          type: 'create',
          node: {
            id: 'sec-1',
            kind: 'section',
            pageId: pid,
            name: '方案 A',
            x: -40,
            y: -40,
            width: 1000,
            height: 800,
            order: -1,
            content: {}
          }
        },
        {
          type: 'create',
          node: {
            id: 'text-1',
            kind: 'text',
            pageId: pid,
            name: '标题',
            x: 0,
            y: 0,
            width: 480,
            height: 72,
            order: 0,
            content: { text: '导出验收标题', size: 'large' }
          }
        },
        {
          type: 'create',
          node: {
            id: 'frame-1',
            kind: 'browser',
            pageId: pid,
            name: '首页',
            x: 0,
            y: 100,
            width: 900,
            height: 600,
            order: 1,
            content: { homeUrl: 'about:blank' }
          }
        }
      ]),
    { id: project.id, pid: pageId }
  )
  return pageId
}

describe('分区节点', () => {
  it('新建分区覆盖当前内容包围盒，并渲染成虚线底板', async () => {
    await seedPage()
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

    await page.getByTestId('design-canvas-section').waitFor({ timeout: 10000 })
    const sectionText = await page.getByTestId('design-canvas-section').first().textContent()
    expect(sectionText).toContain('方案 A')

    // 再建一个：应把已有分区也框住
    await page.evaluate(() => {
      window.prompt = () => '方案 B'
    })
    await page.getByTestId('design-canvas-add-section').click()
    await page.waitForFunction(
      async (id) => {
        const snapshot = await window.api.canvas.snapshot(id)
        const sections = Object.values(snapshot.doc.nodes).filter((node) => node.kind === 'section')
        return sections.length === 2
      },
      project.id,
      { timeout: 10000 }
    )
    const sections = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes).filter((node) => node.kind === 'section')
    }, project.id)
    const second = sections.find((node) => node.name === '方案 B')
    expect(second.width).toBeGreaterThan(1000)
    // 新分区在最底层：order 低于所有其它节点
    const all = await page.evaluate(async (id) => {
      const snapshot = await window.api.canvas.snapshot(id)
      return Object.values(snapshot.doc.nodes)
    }, project.id)
    const others = all.filter((node) => node.id !== second.id && node.kind !== 'section')
    expect(Math.min(...others.map((node) => node.order))).toBeGreaterThan(second.order)
  }, 120000)
})

describe('导出 PNG / PDF', () => {
  it('导出当前页为真实 PNG，尺寸与内容包围盒一致', async () => {
    const pageId = await seedPage()
    const target = path.join(projectDir, 'canvas.png')
    await ctx.electronApp.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
    }, target)
    const result = await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.exportPage({ projectId: id, pageId: pid, format: 'png' }),
      { id: project.id, pid: pageId }
    )
    expect(result.ok).toBe(true)
    expect(result.path).toBe(target)
    const buffer = fs.readFileSync(target)
    expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)
    // 文件里的真实尺寸与返回的一致（不假设窗口视口能装下整页）
    expect(buffer.readUInt32BE(16)).toBe(result.width)
    expect(buffer.readUInt32BE(20)).toBe(result.height)
    // 至少要有内容本身这么大，不能被裁成一小块
    expect(result.width).toBeGreaterThanOrEqual(1000)
  }, 120000)

  it('导出 PDF 是合法 PDF 文件', async () => {
    const pageId = await seedPage()
    const target = path.join(projectDir, 'canvas.pdf')
    await ctx.electronApp.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
    }, target)
    const result = await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.exportPage({ projectId: id, pageId: pid, format: 'pdf' }),
      { id: project.id, pid: pageId }
    )
    expect(result.ok).toBe(true)
    const buffer = fs.readFileSync(target)
    expect(buffer.subarray(0, 4).equals(PDF_SIGNATURE)).toBe(true)
    expect(buffer.length).toBeGreaterThan(1000)
  }, 120000)

  it('取消保存对话框时不写文件、不报错', async () => {
    const pageId = await seedPage()
    await ctx.electronApp.evaluate(({ dialog }) => {
      dialog.showSaveDialog = async () => ({ canceled: true, filePath: undefined })
    })
    const result = await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.exportPage({ projectId: id, pageId: pid, format: 'png' }),
      { id: project.id, pid: pageId }
    )
    expect(result.ok).toBe(false)
    expect(result.canceled).toBe(true)
    expect(fs.readdirSync(projectDir).filter((name) => name.endsWith('.png'))).toHaveLength(0)
  }, 90000)
})

describe('画布同步 outbox', () => {
  it('每次提交都写一条 canvas_docs 变更，revision 单调递增', async () => {
    await seedPage()
    await page.evaluate(
      async ({ id }) => window.api.canvas.apply(id, [{ type: 'move', id: 'text-1', x: 60, y: 60 }]),
      { id: project.id }
    )
    // 远程服务在启动时把事件存储挂到 globalThis；借它读真实 outbox。
    const rows = await ctx.electronApp.evaluate(() => {
      const store = globalThis.__miniagentRemoteEvents
      if (!store || !store.db) return null
      return store.db
        .prepare(
          "SELECT entity, entity_id, op, new_version, payload FROM sync_changes WHERE entity='canvas_docs' ORDER BY seq"
        )
        .all()
        .map((row) => ({
          entity: row.entity,
          entityId: row.entity_id,
          op: row.op,
          version: row.new_version,
          revision: JSON.parse(row.payload).revision
        }))
    })
    expect(rows).not.toBeNull()
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.entity).toBe('canvas_docs')
      expect(row.entityId).toBe(project.id)
      expect(row.op).toBe('update')
      // 版本号就是文档 revision，两者必须一致
      expect(row.version).toBe(row.revision)
    }
    const versions = rows.map((row) => row.version)
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
  }, 120000)
})
