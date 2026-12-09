// 本地端砚真实 Agent 回归（opt-in，默认跳过）。
// 运行前提：
//   1. 本机用户数据（APPDATA/miniagent）中已配置「端砚」供应商与可用 Key；
//   2. 显式设置 MINIAGENT_LOCAL_PROVIDER_E2E=1 后再运行本文件。
// 说明：复制用户数据时必须同时复制 Local State，否则 Chromium OSCrypt 无法解密已保存的 Key。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeApp, launchApp, unexpectedErrors } from './helpers'

const REAL_USER_DATA = path.join(process.env.APPDATA || os.homedir(), 'miniagent')
const COPY_FILES = ['miniagent.db', 'miniagent.db-wal', 'miniagent.db-shm', 'Local State']

const LOCAL_E2E = process.env.MINIAGENT_LOCAL_PROVIDER_E2E === '1'

let ctx
let userData

beforeEach(async () => {
  if (!LOCAL_E2E) return
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-local-provider-'))
  for (const name of COPY_FILES) {
    const from = path.join(REAL_USER_DATA, name)
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(userData, name))
  }
  ctx = await launchApp({ reuseUserData: userData })
})

afterEach(async () => {
  if (!LOCAL_E2E) return
  if (ctx) await closeApp(ctx.electronApp, ctx.mock)
  ctx = null
  if (userData && process.env.KEEP_LOCAL_PROVIDER_USER_DATA === '1') {
    console.log('LOCAL_USER_DATA_KEPT', userData)
    userData = null
    return
  }
  if (userData) fs.rmSync(userData, { recursive: true, force: true })
  userData = null
})

async function selectDuanYan(win) {
  await win.getByTestId('nav-chat').click()
  await win.getByTestId('new-conv').click()
  await win.getByTestId('composer-model').click()
  await win.getByRole('menuitemradio', { name: /端砚/ }).click()
  // 菜单下钻是异步的；等到端砚独有模型出现后再点同名模型，避免落到 qwen。
  await win.getByText('kimi-k3.1-pro', { exact: true }).waitFor({ timeout: 10000 })
  await win.getByRole('menuitemradio', { name: /deepseek-v4\.1-flash-1017/ }).click()
  await win
    .getByText('端砚 / deepseek-v4.1-flash-1017', { exact: true })
    .waitFor({ timeout: 10000 })
}

describe.skipIf(!LOCAL_E2E)('本地端砚提供商 Agent 实测（opt-in）', () => {
  it('真实 Agent 工具调用：write_file 确认后落盘', { timeout: 300000 }, async () => {
    const { win, consoleErrors } = ctx
    const workspaceDir = path.join(process.cwd(), 'workspace')
    const target = path.join(workspaceDir, 'local-provider-agent-test.txt')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.rmSync(target, { force: true })

    await selectDuanYan(win)

    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /变更前确认/ }).click()
    await win.getByTestId('agent-toggle').getByText('变更前确认').waitFor({ timeout: 10000 })

    const prompt = `请使用 write_file 工具，在目录 ${workspaceDir} 下创建文件 local-provider-agent-test.txt，文件内容为：LOCAL-AGENT-OK。写完后只回复：完成。`
    await win.getByTestId('chat-input').fill(prompt)
    await win.keyboard.press('Enter')

    let chatText = ''
    let confirmed = false
    for (let i = 0; i < 48; i += 1) {
      if ((await win.getByText('Agent 请求确认').count()) > 0) {
        confirmed = true
        break
      }
      chatText = await win.evaluate(
        () => document.querySelector('[data-testid="chat-main"]')?.innerText || ''
      )
      if (chatText.includes('出错')) break
      if (i % 6 === 0) console.log('LOCAL_AGENT_WAIT', i * 5, JSON.stringify(chatText.slice(-300)))
      await win.waitForTimeout(5000)
    }
    if (!confirmed) {
      console.log('LOCAL_AGENT_NO_CONFIRM', JSON.stringify(chatText.slice(-1200)))
      await win.screenshot({ path: path.join(process.cwd(), '.tmp-local-provider-agent.png') })
      throw new Error('未等到 write_file 确认卡')
    }

    await win.getByText('write_file').first().waitFor({ timeout: 20000 })
    const confirmText = await win
      .getByText('Agent 请求确认')
      .first()
      .evaluate((el) => el.parentElement?.innerText || '')
    console.log('LOCAL_AGENT_CONFIRM', JSON.stringify(confirmText.slice(0, 500)))
    await win.getByText('允许写入').click()

    await win
      .getByTestId('message-generating')
      .first()
      .waitFor({ state: 'detached', timeout: 180000 })
    await win.waitForTimeout(1000)

    const content = fs.readFileSync(target, 'utf8')
    console.log('LOCAL_AGENT_FILE', JSON.stringify(content))
    expect(content).toContain('LOCAL-AGENT-OK')

    chatText = await win.evaluate(
      () => document.querySelector('[data-testid="chat-main"]')?.innerText || ''
    )
    console.log('LOCAL_AGENT_CHAT_TAIL', JSON.stringify(chatText.slice(-700)))
    expect(chatText).toContain('完成')
    expect(chatText).not.toContain('出错')
    expect(unexpectedErrors(consoleErrors)).toEqual([])

    fs.rmSync(target, { force: true })
  })
})
