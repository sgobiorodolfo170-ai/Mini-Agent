import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, setupProviderAndKey, startChat, unexpectedErrors } from './helpers'

let ctx

beforeEach(async () => {
  ctx = await launchApp()
})

afterEach(async () => {
  if (ctx) await closeApp(ctx.electronApp, ctx.mock)
  ctx = null
})

describe('对话全链路（真实 UI → IPC → 网关 → mock 模型服务）', () => {
  it('配置供应商+Key → 探测 ok → 流式对话完成', async () => {
    const { win, mock, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')

    await win.getByText('一键探测').click()
    // Key 状态改为中文徽标（F21）：ok → 正常
    await win.getByText('正常', { exact: true }).first().waitFor({ timeout: 15000 })

    await startChat(win, '你好')
    await win.getByText('E2E模拟回复').waitFor({ timeout: 25000 })
    await win.getByText('生成中…').waitFor({ state: 'detached', timeout: 20000 })

    expect(mock.state.requests.some((r) => r.path.includes('/chat/completions'))).toBe(true)
    expect(unexpectedErrors(consoleErrors)).toEqual([])
  })

  it('当前 Key 429 自动切换下一把，回答不受影响', async () => {
    const { win, mock } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-bad')
    mock.state.failKeys.add('sk-bad')

    await win.getByText('添加 Key', { exact: true }).click()
    await win.getByPlaceholder('备注（可选）').fill('好Key')
    await win.getByPlaceholder('sk-...').fill('sk-good')
    await win.getByTestId('k-save').click()

    await startChat(win, '问题一句话')
    await win.getByText('E2E模拟回复').waitFor({ timeout: 30000 })

    const chatReqs = mock.state.requests.filter(
      (r) => r.path.includes('/chat/completions') && r.body.stream
    )
    expect(chatReqs.length).toBeGreaterThanOrEqual(2)
    expect(chatReqs[0].auth).toBe('Bearer sk-bad')
    expect(chatReqs[chatReqs.length - 1].auth).toBe('Bearer sk-good')
  })

  it('停止生成：流式中点击停止后消息标记已停止', async () => {
    const { win, mock } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    mock.state.mode = 'hang'

    await startChat(win, '一个很长的回答')
    await win.getByText('停止', { exact: true }).waitFor({ timeout: 20000 })
    await win.getByText('停止', { exact: true }).click()
    // 任务以 agent.run 执行，agent-run 卡片也有「已停止」徽标：限定在聊天主区
    await win.getByTestId('chat-main').getByText('已停止').waitFor({ timeout: 20000 })
    await win.getByText('部分回答').waitFor({ timeout: 10000 })

    mock.state.mode = 'normal'
  })

  it('重新生成：旧回复被替换为新回答', async () => {
    const { win } = ctx
    await setupProviderAndKey(win, ctx.mock.url, 'sk-good')

    await startChat(win, '你好')
    await win.getByText('E2E模拟回复').waitFor({ timeout: 25000 })
    await win.getByText('生成中…').waitFor({ state: 'detached', timeout: 20000 })

    await win.getByRole('button', { name: '重新生成回答' }).click()
    await win.getByText('生成中…').waitFor({ state: 'detached', timeout: 25000 })
    expect(await win.getByText('E2E模拟回复').count()).toBe(1)
  })

  it('编辑消息：输入框固定两行，宽度按气泡翻倍', { timeout: 60000 }, async () => {
    const { win, mock, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    await startChat(win, '请回复测试')
    await win.getByText('E2E模拟回复').waitFor({ timeout: 25000 })
    await win
      .getByTestId('message-generating')
      .first()
      .waitFor({ state: 'detached', timeout: 20000 })

    const before = await win.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-main"] .message-text.bg-brand-soft')
      const cs = el ? getComputedStyle(el) : null
      const r = el ? el.getBoundingClientRect() : null
      return {
        width: r ? r.width : 0,
        inputWidth: r && cs ? r.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) : 0
      }
    })

    await win.getByRole('button', { name: '编辑消息' }).first().click()
    const ta = win.locator('textarea[aria-label="编辑消息"]')
    await ta.waitFor()
    const after = await win.evaluate(() => {
      const el = document.querySelector('textarea[aria-label="编辑消息"]')
      const bubble = el ? el.closest('.message-text') : null
      const cs = el ? getComputedStyle(el) : null
      const r = el ? el.getBoundingClientRect() : null
      const br = bubble ? bubble.getBoundingClientRect() : null
      return {
        width: r ? r.width : 0,
        height: r ? r.height : 0,
        bubbleWidth: br ? br.width : 0,
        rows: el ? el.rows : 0,
        lineHeight: cs ? parseFloat(cs.lineHeight) : 0,
        padding: cs ? parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) : 0
      }
    })
    console.log('MESSAGE_EDIT_METRICS', JSON.stringify({ before, after }))

    expect(after.rows).toBe(2)
    expect(after.bubbleWidth).toBeGreaterThanOrEqual(before.width * 1.9)
    expect(after.width).toBeGreaterThanOrEqual(before.inputWidth * 1.8)
    expect(after.height).toBeLessThanOrEqual(after.lineHeight * 2 + after.padding + 8)
    expect(unexpectedErrors(consoleErrors)).toEqual([])
  })

  it('上下文窗口弹层：展示真实请求的全部分类，而不只是消息字数', async () => {
    const { win, mock } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    await startChat(win, '你好')
    await win.getByText('E2E模拟回复').waitFor({ timeout: 25000 })
    await win.getByText('生成中…').waitFor({ state: 'detached', timeout: 20000 })

    await win.getByTestId('composer-usage').click()
    const popover = win.getByTestId('composer-usage-popover')
    await popover.waitFor()
    const text = await popover.innerText()
    // 来自主进程对真实请求的拆解：系统提示、工具定义、用户消息都要在
    expect(text).toContain('系统提示')
    expect(text).toContain('工具定义')
    expect(text).toContain('用户消息')
    await win.keyboard.press('Escape')
  })

  it('草稿按会话隔离：切换会话只显示各自的未发送内容', async () => {
    const { win } = ctx
    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    const input = win.getByTestId('chat-input')
    await input.fill('会话一的草稿')

    // 新建第二个会话：输入框应为空，不能带着上一个会话的草稿
    await win.getByTestId('new-conv').click()
    expect(await input.inputValue()).toBe('')
    await input.fill('会话二的草稿')

    // 列表按最近更新排序：第二个会话在前，第一个会话在后
    await win.getByTestId('conv-item').nth(1).click()
    expect(await input.inputValue()).toBe('会话一的草稿')
    await win.getByTestId('conv-item').nth(0).click()
    expect(await input.inputValue()).toBe('会话二的草稿')
  })

  it('重启后：供应商/Key/会话/消息全部持久化', async () => {
    await setupProviderAndKey(ctx.win, ctx.mock.url, 'sk-good')
    await startChat(ctx.win, '持久化问题')
    await ctx.win.getByText('E2E模拟回复').waitFor({ timeout: 25000 })
    // 等 done 落库（delta 已完整渲染但 done 事件可能滞后；不等的话关闭会留 streaming 僵尸消息）
    await ctx.win.getByText('生成中…').waitFor({ state: 'detached', timeout: 20000 })
    const userData = ctx.userData
    await closeApp(ctx.electronApp, ctx.mock)
    ctx = null

    const second = await launchApp({ reuseUserData: userData })
    // 首轮提示词「持久化问题」自动命名会话（优化失败时回退原文截断），不再叫「新会话」
    await second.win.getByText('持久化问题', { exact: true }).first().waitFor({ timeout: 15000 })
    await second.win.getByTestId('nav-settings').click()
    await second.win.getByTestId('provider-name').waitFor({ timeout: 15000 })
    await second.win.getByTestId('nav-chat').click()
    // 显式点击侧栏会话（启动自动恢复是异步竞态；真实用户行为是点击会话项查看历史）
    await second.win.getByText('持久化问题', { exact: true }).first().click()
    await second.win.getByText('E2E模拟回复').waitFor({ timeout: 30000 })
    await closeApp(second.electronApp, second.mock)
  })
})
