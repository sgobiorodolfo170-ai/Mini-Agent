import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

const PDF_SIGNATURE = Buffer.from('%PDF')

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-pdf-pages-e2e-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '多页验收', path: dir }),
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

/**
 * 统计 PDF 页数：只看 `/Type /Page`（排除 `/Pages`）。
 * 这是"文件里真的有几页"，不是"我们以为导出了几页"。
 */
function countPdfPages(buffer) {
  const text = buffer.toString('latin1')
  const pageObjects = text.match(/\/Type\s*\/Page(?![s\w])/g) || []
  const boxes = text.match(/\/MediaBox\s*\[[^\]]*\]/g) || []
  // 调试用：把页数与纸张尺寸一起打出来，避免"数错了正则"被当成产品问题
  if (process.env.PDF_DEBUG) {
    console.error('PDF_PAGES', pageObjects.length, 'MEDIABOX', boxes.slice(0, 4).join(' | '))
  }
  return pageObjects.length
}

async function stubSave(file) {
  await ctx.electronApp.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
  }, file)
}

/** 建两个画布页，各放一个文本节点。 */
async function seedTwoPages() {
  const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
  const first = Object.values(snapshot.doc.pages)[0].id
  await page.evaluate(
    async ({ id, pid }) =>
      window.api.canvas.applyMany(id, [
        {
          type: 'create',
          node: {
            id: 'text-a',
            kind: 'text',
            pageId: pid,
            name: '首页',
            x: 0,
            y: 0,
            width: 480,
            height: 96,
            order: 0,
            content: { text: '第一页内容', size: 'large' }
          }
        }
      ]),
    { id: project.id, pid: first }
  )
  // create-page 需要完整 page 对象（内核只接受结构，不负责生成 id）
  const created = await page.evaluate(
    async (id) =>
      window.api.canvas.applyMany(id, [
        { type: 'create-page', page: { id: 'page-two', name: '第二页', order: 1 } }
      ]),
    project.id
  )
  expect(created.ok).toBe(true)
  const pages = await page.evaluate(async (id) => {
    const snapshot = await window.api.canvas.snapshot(id)
    return Object.values(snapshot.doc.pages).sort((a, b) => a.order - b.order)
  }, project.id)
  const second = pages[1].id
  await page.evaluate(
    async ({ id, pid }) =>
      window.api.canvas.applyMany(id, [
        {
          type: 'create',
          node: {
            id: 'text-b',
            kind: 'text',
            pageId: pid,
            name: '次页',
            x: 0,
            y: 0,
            width: 480,
            height: 96,
            order: 0,
            content: { text: '第二页内容', size: 'large' }
          }
        }
      ]),
    { id: project.id, pid: second }
  )
  return { first, second }
}

describe('画布导出：全部页 PDF', () => {
  it('两个画布页导成两页 PDF，文件里真的有两页', async () => {
    const seeded = await seedTwoPages()
    expect(seeded.second).toBeTruthy()
    const target = path.join(projectDir, 'all-pages.pdf')
    await stubSave(target)

    const result = await page.evaluate(
      async (id) => window.api.canvas.exportPage({ projectId: id, format: 'pdf', allPages: true }),
      project.id
    )
    expect(result.ok).toBe(true)
    if (process.env.PDF_DEBUG) console.error('EXPORT_RESULT', JSON.stringify(result))
    expect(result.pages).toBe(2)

    const buffer = fs.readFileSync(target)
    expect(buffer.subarray(0, 4).equals(PDF_SIGNATURE)).toBe(true)
    // 留档：失败时能看到真实页数与纸张尺寸
    fs.writeFileSync(path.join(os.tmpdir(), 'pdf-debug-allpages.pdf'), buffer)
    expect(countPdfPages(buffer)).toBe(2)
  }, 180000)

  it('只导出当前页时仍然是一页（不回归）', async () => {
    const seeded = await seedTwoPages()
    const target = path.join(projectDir, 'one-page.pdf')
    await stubSave(target)
    const result = await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.exportPage({ projectId: id, pageId: pid, format: 'pdf' }),
      { id: project.id, pid: seeded.first }
    )
    expect(result.ok).toBe(true)
    expect(result.pages).toBeUndefined()
    const buffer = fs.readFileSync(target)
    expect(countPdfPages(buffer)).toBe(1)
  }, 180000)

  it('空页被跳过：只有一页有内容时导出一页', async () => {
    const snapshot = await page.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const first = Object.values(snapshot.doc.pages)[0].id
    await page.evaluate(
      async ({ id, pid }) =>
        window.api.canvas.applyMany(id, [
          {
            type: 'create',
            node: {
              id: 'only',
              kind: 'text',
              pageId: pid,
              name: '唯一',
              x: 0,
              y: 0,
              width: 400,
              height: 80,
              order: 0,
              content: { text: '唯一内容', size: 'medium' }
            }
          }
        ]),
      { id: project.id, pid: first }
    )
    // 再加一个空页
    await page.evaluate(
      async (id) =>
        window.api.canvas.applyMany(id, [
          { type: 'create-page', page: { id: 'page-empty', name: '空页', order: 1 } }
        ]),
      project.id
    )
    const target = path.join(projectDir, 'skip-empty.pdf')
    await stubSave(target)
    const result = await page.evaluate(
      async (id) => window.api.canvas.exportPage({ projectId: id, format: 'pdf', allPages: true }),
      project.id
    )
    expect(result.ok).toBe(true)
    expect(result.pages).toBe(1)
    expect(countPdfPages(fs.readFileSync(target))).toBe(1)
  }, 180000)

  it('全部页都空时明确拒绝，不写空文件', async () => {
    const target = path.join(projectDir, 'empty.pdf')
    await stubSave(target)
    const result = await page.evaluate(
      async (id) => window.api.canvas.exportPage({ projectId: id, format: 'pdf', allPages: true }),
      project.id
    )
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('没有内容')
    expect(fs.existsSync(target)).toBe(false)
  }, 120000)

  it('PNG 不支持 allPages：仍然只导当前页', async () => {
    const seeded = await seedTwoPages()
    const target = path.join(projectDir, 'all.png')
    await stubSave(target)
    const result = await page.evaluate(
      async (id) => window.api.canvas.exportPage({ projectId: id, format: 'png', allPages: true }),
      project.id
    )
    // PNG 是位图，没有"多页"的承载形式：走单页分支
    expect(result.ok).toBe(true)
    expect(result.pages).toBeUndefined()
    expect(fs.readFileSync(target).subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    )
    expect(seeded.first).toBeTruthy()
  }, 180000)
})
