// 项目会话在重启后的「继续对话」：普通发送必须保留项目上下文，
// 重新生成必须回到 Agent 链路（工具 + 项目工作目录 + 项目指令），
// 不能退化成没有项目信息的普通聊天。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { closeApp, launchApp, patchOpenDialog, setupProviderAndKey } from './helpers'

let ctx
let second
let mock
let dir

beforeEach(async () => {
  ctx = await launchApp()
  mock = ctx.mock
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-project-continue-'))
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# CONTINUE_PROJECT_MARKER\n\n项目约定。\n')
})

afterEach(async () => {
  if (ctx) await closeApp(ctx.electronApp)
  if (second) await closeApp(second.electronApp)
  if (mock) await mock.close()
  if (dir) fs.rmSync(dir, { recursive: true, force: true })
  ctx = null
  second = null
  mock = null
  dir = null
})

function chatRequests() {
  return mock.state.requests.filter(
    (r) => r.path.endsWith('/chat/completions') && r.body && r.body.stream
  )
}

function systemText(request) {
  return (request.body.messages || [])
    .filter((m) => m.role === 'system')
    .map((m) => m.content || '')
    .join('\n')
}

async function createProjectConversation(win, name) {
  await patchOpenDialog(ctx.electronApp, dir)
  await win.getByTestId('nav-chat').click()
  await win.getByTestId('project-add').click()
  await win.getByTestId('project-workspace-index').uncheck()
  await win.getByTestId('project-worktree').uncheck()
  await win.getByTestId('project-name').fill(name)
  await win.getByTestId('project-pick').click()
  await win.getByTestId('project-confirm').click()
  const projectRow = win.locator('[data-testid="project-item"]', { hasText: name })
  await projectRow.waitFor()
  await projectRow.locator('[data-testid="project-new-conv"]').click()
  await projectRow.locator('[data-testid="conv-item"]').first().waitFor()
  return projectRow
}

async function restart() {
  const userData = ctx.userData
  await closeApp(ctx.electronApp)
  ctx = null
  second = await launchApp({ reuseUserData: userData, mock })
  await second.win.getByTestId('nav-chat').waitFor({ timeout: 15000 })
  return second.win
}

describe('项目会话重启后继续对话', () => {
  it('直接发送：保留项目工作目录与项目指令', async () => {
    const { win } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    await createProjectConversation(win, '直接发送项目')

    await win.getByTestId('chat-input').fill('第一轮')
    await win.keyboard.press('Enter')
    await win.getByText('你好！这是E2E模拟回复。').waitFor({ timeout: 30000 })

    const win2 = await restart()
    const projectRow = win2.locator('[data-testid="project-item"]', { hasText: '直接发送项目' })
    await projectRow.locator('[data-testid="conv-item"]').first().click()
    await win2.getByTestId('chat-input').fill('第二轮')
    await win2.keyboard.press('Enter')
    await win2.getByText('你好！这是E2E模拟回复。').last().waitFor({ timeout: 30000 })

    const system = systemText(chatRequests().at(-1))
    expect(system).toContain(dir)
    expect(system).toContain('CONTINUE_PROJECT_MARKER')
  })

  it('重新生成：回到 Agent 链路，保留工具与项目上下文', async () => {
    const { win } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    await createProjectConversation(win, '重新生成项目')

    await win.getByTestId('chat-input').fill('第一轮')
    await win.keyboard.press('Enter')
    await win.getByText('你好！这是E2E模拟回复。').waitFor({ timeout: 30000 })
    const convId = await win.evaluate(async () => {
      const list = await window.api.conversations.list()
      return list[0].id
    })

    const win2 = await restart()
    const before = chatRequests().length
    await win2.evaluate((id) => window.api.chat.regenerate(id), convId)
    await expect.poll(() => chatRequests().length, { timeout: 30000 }).toBeGreaterThan(before)

    const request = chatRequests().at(-1)
    expect(request.body.tools && request.body.tools.length).toBeTruthy()
    const system = systemText(request)
    expect(system).toContain(dir)
    expect(system).toContain('CONTINUE_PROJECT_MARKER')
  })
})
