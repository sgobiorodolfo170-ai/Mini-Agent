import path from 'path'
import fs from 'fs'
import os from 'os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closeApp,
  launchApp,
  patchOpenDialog,
  setupProviderAndKey,
  unexpectedErrors
} from './helpers'

let ctx

beforeEach(async () => {
  ctx = await launchApp()
})

afterEach(async () => {
  if (ctx) await closeApp(ctx.electronApp, ctx.mock)
  ctx = null
})

describe('Agent 全链路（工具调用 + 分级确认 + 执行日志）', () => {
  it('项目会话写文件：无需另行授权即可真实落盘，日志可回放', async () => {
    const { electronApp, win, mock, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-agent-project-'))
    await patchOpenDialog(electronApp, dir)
    await win.getByTestId('nav-chat').click()
    await win.getByTestId('project-add').click()
    await win.getByTestId('project-name').fill('自动授权项目')
    await win.getByTestId('project-worktree').uncheck()
    await win.getByTestId('project-workspace-index').uncheck()
    await win.getByTestId('project-pick').click()
    await win.getByTestId('project-confirm').click()
    await win.locator('[data-testid="project-item"] [data-testid="project-new-conv"]').click()
    mock.state.agentFile = path.join(dir, 'e2e-out.txt')

    // 变更前确认：写入工具必须弹窗审批
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /变更前确认/ }).click()
    // 任务态 placeholder 为「提出后续修改要求」，这里用稳定的 testid 定位输入框
    await win.getByTestId('chat-input').fill('把结果写入文件')
    await win.keyboard.press('Enter')

    await win.getByText('Agent 请求确认').waitFor({ timeout: 45000 })
    await win.getByText('write_file').first().waitFor({ timeout: 10000 })
    // 主操作文案具体到动作（write_file → 允许写入）
    await win.getByText('允许写入').click()
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })

    expect(fs.readFileSync(mock.state.agentFile, 'utf8')).toBe('E2E写入内容')

    await win.getByTestId('nav-agent').click()
    await win.getByTestId('agent-run').click()
    await win.getByText('write_file').first().waitFor({ timeout: 15000 })
    // 步骤卡参数默认折叠（F17）：写入内容在参数 JSON 中，展开后断言回放
    await win.getByText('参数', { exact: true }).click()
    await win.getByText('E2E写入内容').first().waitFor({ timeout: 15000 })

    expect(unexpectedErrors(consoleErrors)).toEqual([])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('完全访问：写入不再逐次确认，直接执行并留下权限来源审计', async () => {
    const { win, mock, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')

    // 独立会话自动落入内置公共目录（安装目录内 workspace），无需任何配置
    const workspaceDir = path.join(process.cwd(), 'workspace')
    mock.state.agentFile = path.join(workspaceDir, 'full-out.txt')
    // 完全访问用例：写入后追加一条普通命令，验证免确认直接执行
    mock.state.agentCommand = true

    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /完全访问/ }).click()
    await win.getByTestId('chat-input').fill('把结果写入文件')
    await win.keyboard.press('Enter')

    // 关键差异：不出现「Agent 请求确认」，任务直接完成
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })
    expect(await win.getByText('Agent 请求确认').count()).toBe(0)
    expect(fs.readFileSync(mock.state.agentFile, 'utf8')).toBe('E2E写入内容')

    // 审计：写入与普通命令都记录 permission:full（命令未弹卡直接执行）
    await win.getByTestId('nav-agent').click()
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：permission:full').first().waitFor({ timeout: 15000 })
    expect(await win.getByText('确认方式：permission:full').count()).toBe(2)
    await win.getByText('run_command').first().waitFor({ timeout: 15000 })

    expect(unexpectedErrors(consoleErrors)).toEqual([])
    fs.rmSync(mock.state.agentFile, { force: true })
  })

  it('命令沙箱开启但未安装（fail closed）：普通命令也升档弹卡，批准后以失败安全收场不直跑', async () => {
    const { win, mock, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')

    const workspaceDir = path.join(process.cwd(), 'workspace')
    mock.state.agentFile = path.join(workspaceDir, 'sandbox-fc-out.txt')
    mock.state.agentCommand = true
    // 打开命令沙箱开关（e2e 环境从未安装沙箱 → isReady=false → decide 层 fail closed）
    await win.evaluate(() => window.api.settings.set('agentCommandSandbox', 'on'))

    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /完全访问/ }).click()
    await win.getByTestId('chat-input').fill('把结果写入文件')
    await win.keyboard.press('Enter')

    // 关键差异：普通命令（Write-Output）不再免确认直跑，而是升档弹卡
    await win.getByText('Agent 请求确认').waitFor({ timeout: 45000 })
    await win.getByRole('dialog').getByText('run_command').first().waitFor({ timeout: 10000 })
    await win.getByRole('dialog').getByRole('button', { name: '允许执行' }).click()

    // 批准后命令进沙箱执行器：未安装 → 失败安全（拒绝执行并回传错误），任务照常收尾
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })
    expect(fs.readFileSync(mock.state.agentFile, 'utf8')).toBe('E2E写入内容')

    // 审计：run_command 决定来自 desktop；执行结果是失败安全文案（未以普通权限执行）
    await win.getByTestId('nav-agent').click()
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：desktop').first().waitFor({ timeout: 15000 })
    await win.getByText(/命令沙箱（失败安全/).first().waitFor({ timeout: 15000 })

    expect(unexpectedErrors(consoleErrors)).toEqual([])
    fs.rmSync(mock.state.agentFile, { force: true })
  })

  it('计划模式：写入直接拒绝、不弹确认卡并落审计', async () => {
    const { win, mock, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')

    const workspaceDir = path.join(process.cwd(), 'workspace')
    mock.state.agentFile = path.join(workspaceDir, 'plan-out.txt')

    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /计划模式/ }).click()
    await win.getByTestId('chat-input').fill('把结果写入文件')
    await win.keyboard.press('Enter')

    // 关键差异：不弹确认卡，写入被直接拒绝，文件不存在
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })
    expect(await win.getByText('Agent 请求确认').count()).toBe(0)
    expect(fs.existsSync(mock.state.agentFile)).toBe(false)

    // 审计：拒绝调用记录 permission:plan，错误文案说明只做分析与规划
    await win.getByTestId('nav-agent').click()
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：permission:plan').first().waitFor({ timeout: 15000 })
    await win.getByText('授权拒绝: 计划模式不允许产生副作用的操作').first().waitFor({
      timeout: 15000
    })

    expect(unexpectedErrors(consoleErrors)).toEqual([])
  })

  it('变更前确认：拒绝后不落盘，任务正常收尾', async () => {
    const { electronApp, win, mock, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-agent-reject-'))
    await patchOpenDialog(electronApp, dir)
    await win.getByTestId('nav-chat').click()
    await win.getByTestId('project-add').click()
    await win.getByTestId('project-name').fill('拒绝确认项目')
    await win.getByTestId('project-worktree').uncheck()
    await win.getByTestId('project-workspace-index').uncheck()
    await win.getByTestId('project-pick').click()
    await win.getByTestId('project-confirm').click()
    await win.locator('[data-testid="project-item"] [data-testid="project-new-conv"]').click()
    mock.state.agentFile = path.join(dir, 'reject-out.txt')

    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /变更前确认/ }).click()
    await win.getByTestId('chat-input').fill('把结果写入文件')
    await win.keyboard.press('Enter')

    // 卡片出现：工具名与风险徽标（routine → 常规变更），点「拒绝」
    await win.getByText('Agent 请求确认（待处理 1）').waitFor({ timeout: 45000 })
    await win.getByText('write_file').first().waitFor({ timeout: 10000 })
    await win.getByText('常规变更').first().waitFor({ timeout: 10000 })
    await win.getByRole('button', { name: '拒绝', exact: true }).click()

    // 拒绝后运行照常收尾（mock 罐头回复），但文件从未落盘
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })
    expect(fs.existsSync(mock.state.agentFile)).toBe(false)

    expect(unexpectedErrors(consoleErrors)).toEqual([])
  })
})
