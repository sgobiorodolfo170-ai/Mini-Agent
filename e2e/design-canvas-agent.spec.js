import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, setupProviderAndKey, unexpectedErrors } from './helpers'

let ctx
let projectDir

beforeEach(async () => {
  ctx = await launchApp()
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-canvas-agent-'))
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({
      name: 'agent-canvas-fixture',
      private: true,
      scripts: { dev: 'node server.js' }
    })
  )
  fs.writeFileSync(
    path.join(projectDir, 'server.js'),
    `const http=require('http');http.createServer((q,s)=>{s.writeHead(200);s.end('<h1>ok</h1>')}).listen(Number(process.env.PORT),'127.0.0.1')`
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

describe('Agent 画布工具链路', () => {
  it('模型调用 canvas_add_text 后，画布文档真的多了一个文本对象', async () => {
    const { win, mock } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')

    // 建项目 + 在该项目下开一个新会话（画布工具只在有关联项目时注册）
    const project = await win.evaluate(
      (dir) => window.api.projects.create({ name: '画布 Agent 验收', path: dir }),
      projectDir
    )
    await win.evaluate(
      async ({ dir, id }) => {
        await window.api.projects.update({ id, patch: { workspaceMode: 'shared' } })
        await window.api.conversations.create({
          title: '画布任务',
          projectId: id,
          workingDir: dir
        })
      },
      { dir: projectDir, id: project.id }
    )
    await win.reload()
    await win.getByTestId('nav-chat').click()
    const conv = win.locator('[data-testid="conv-item"]').first()
    await conv.waitFor({ timeout: 15000 })
    await conv.click()

    // 让模拟模型先调画布工具，再正常作答
    mock.state.canvasToolCall = {
      name: 'canvas_add_text',
      arguments: { text: 'Agent 写入的标题', size: 'large' }
    }

    await win.getByTestId('chat-input').fill('在画布上写个标题')
    await win.keyboard.press('Enter')

    // 等 Agent 的收尾回复（工具执行后再答一轮）
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 60000 })

    // 文档里确实多了一条文本
    const snapshot = await win.evaluate((id) => window.api.canvas.snapshot(id), project.id)
    const texts = Object.values(snapshot.doc.nodes).filter((node) => node.kind === 'text')
    expect(texts).toHaveLength(1)
    expect(texts[0].content.text).toBe('Agent 写入的标题')
    expect(texts[0].content.size).toBe('large')
    expect(texts[0].name).toContain('Agent 写入的标题')

    // 审计里能看到这次工具调用，且记为 agent 来源的 routine 操作
    const calls = await win.evaluate(async () => {
      const runs = await window.api.agent.runs()
      const run = runs
        .filter((item) => item.status === 'done')
        .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0]
      return run ? window.api.agent.calls(run.id) : []
    })
    const canvasCall = calls.find((call) => call.tool === 'canvas_add_text')
    expect(canvasCall).toBeTruthy()
    expect(canvasCall.risk_level).toBe('routine')
  }, 120000)

  it('没有项目的会话不注册画布工具，模型看不到 canvas_*', async () => {
    const { win, mock } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    mock.state.canvasToolCall = null
    await win.getByTestId('chat-input').fill('你好')
    await win.keyboard.press('Enter')
    await win.getByText('你好！这是E2E模拟回复。').first().waitFor({ timeout: 60000 })
    const body = mock.state.requests.filter((r) => r.path.includes('chat/completions')).at(-1)
    const names = (body.body.tools || []).map((tool) => tool.function.name)
    expect(names.length).toBeGreaterThan(0)
    expect(names.some((name) => name.startsWith('canvas_'))).toBe(false)
    expect(names).toContain('write_file')
  }, 90000)
})
