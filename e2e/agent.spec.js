import path from 'path'
import fs from 'fs'
import os from 'os'
import { execFileSync, spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  closeApp,
  launchApp,
  openAgentRuns,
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

    await openAgentRuns(win)
    await win.getByTestId('agent-run').filter({ hasText: '自动授权项目' }).first().waitFor()
    await win.getByTestId('agent-run').click()
    await win.getByText('write_file').first().waitFor({ timeout: 15000 })
    // 运行详情标题后带出会话所属项目，便于识别来源
    await win.getByTestId('run-detail-project').getByText('自动授权项目').waitFor()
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
    await openAgentRuns(win)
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
    await openAgentRuns(win)
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：desktop').first().waitFor({ timeout: 15000 })
    await win
      .getByText(/命令沙箱（失败安全/)
      .first()
      .waitFor({ timeout: 15000 })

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
    await openAgentRuns(win)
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
    // 这条路径不该在控制台留下错误
    expect(unexpectedErrors(consoleErrors)).toEqual([])

    fs.rmSync(mock.state.agentFile, { force: true })
  })
})

// ---------------------------------------------------------------------------
// 命令沙箱（阶段 2）：语义切换 + 沙箱审计。e2e 环境不装真沙箱——用 csc 编译一个
// 按 helper stdout 协议（OK <exit> <timedOut> <base64>）应答的 stub helper（在当前
// 用户下执行命令），只验证决策层语义（免确认/出界弹卡/审计标记）；沙箱本体的 OS
// 行为属真机验证（引入方案 §五）。
// ---------------------------------------------------------------------------
let stubHelperExe = null
function ensureStubHelper() {
  if (stubHelperExe) return stubHelperExe
  const csc = path.join(
    process.env.WINDIR || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe'
  )
  if (!fs.existsSync(csc)) throw new Error('csc.exe not found for sandbox stub helper')
  const out = path.join(os.tmpdir(), `miniagent-e2e-stub-helper-${process.pid}.exe`)
  execFileSync(
    csc,
    [
      '/nologo',
      '/target:exe',
      '/platform:anycpu',
      `/out:${out}`,
      path.join(process.cwd(), 'e2e', 'fixtures', 'sandbox-stub-helper.cs')
    ],
    { stdio: 'pipe' }
  )
  stubHelperExe = out
  return out
}

// e2e 沙箱就绪条件：交换目录存在（isReady 三件套之一）且沙箱账号在线（本机已安装）
const sandboxE2eReady =
  fs.existsSync('C:\\ProgramData\\MiniAgentSandbox') &&
  spawnSync('net.exe', ['user', 'MiniAgentSandbox'], { windowsHide: true }).status === 0 &&
  spawnSync('net.exe', ['user', 'MiniAgentSandboxNet'], { windowsHide: true }).status === 0

function seedSandbox(userData) {
  const dir = path.join(userData, 'sandbox')
  fs.mkdirSync(dir, { recursive: true })
  fs.copyFileSync(ensureStubHelper(), path.join(dir, 'sandbox-helper.exe'))
  fs.writeFileSync(path.join(dir, 'offline.password'), 'e2e-stub')
  fs.writeFileSync(path.join(dir, 'net.password'), 'e2e-stub')
  // E3：联网档要求防火墙已升级到「只留回环代理端口」；stub 安装直接写标记。
  fs.writeFileSync(
    path.join(dir, 'setup-result.json'),
    JSON.stringify({
      ok: true,
      steps: ['firewall', 'firewall-net', 'compile-helper'],
      account: 'MiniAgentSandbox',
      netAccount: 'MiniAgentSandboxNet',
      swapDir: 'C:\\ProgramData\\MiniAgentSandbox',
      proxyPort: 17890
    })
  )
}

describe.skipIf(!sandboxE2eReady)('命令沙箱（阶段 2：语义切换 + 沙箱审计）', () => {
  it('变更前确认：沙箱可用时普通命令免确认直跑，台账记「确认方式：sandbox」', async () => {
    const { win, mock, userData, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    seedSandbox(userData)
    const workspaceDir = path.join(process.cwd(), 'workspace')
    mock.state.agentFile = path.join(workspaceDir, 'sandbox-p2-confirm.txt')
    mock.state.agentCommand = true
    await win.evaluate(() => window.api.settings.set('agentCommandSandbox', 'on'))

    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /变更前确认/ }).click()
    await win.getByTestId('chat-input').fill('把结果写入文件')
    await win.keyboard.press('Enter')

    // write_file 仍弹卡（沙箱只改变 run_command 的裁定）
    await win.getByText('Agent 请求确认').waitFor({ timeout: 45000 })
    await win.getByRole('dialog').getByRole('button', { name: '允许写入' }).click()
    // run_command 免确认：任务直接收尾，期间不再出现确认卡
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })
    expect(await win.getByRole('dialog').count()).toBe(0)

    await openAgentRuns(win)
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：sandbox').first().waitFor({ timeout: 15000 })
    await win.getByText('沙箱内').first().waitFor({ timeout: 15000 })
    expect(unexpectedErrors(consoleErrors)).toEqual([])
    fs.rmSync(mock.state.agentFile, { force: true })
  }, 60000)

  it('完全访问 + 沙箱可用：出界预判（curl）仍弹确认卡，批准后沙箱内执行', async () => {
    const { win, mock, userData, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    seedSandbox(userData)
    const workspaceDir = path.join(process.cwd(), 'workspace')
    mock.state.agentFile = path.join(workspaceDir, 'sandbox-p2-escalate.txt')
    mock.state.agentCommand = true
    mock.state.agentCommandText = 'curl --version'
    await win.evaluate(() => window.api.settings.set('agentCommandSandbox', 'on'))

    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /完全访问/ }).click()
    await win.getByTestId('chat-input').fill('查一下版本')
    await win.keyboard.press('Enter')

    await win.getByText('Agent 请求确认').waitFor({ timeout: 45000 })
    await win.getByRole('dialog').getByText('run_command').first().waitFor({ timeout: 10000 })
    await win.getByRole('dialog').getByRole('button', { name: '允许执行' }).click()
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })

    await openAgentRuns(win)
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：desktop').first().waitFor({ timeout: 15000 })
    await win.getByText('沙箱内').first().waitFor({ timeout: 15000 })
    expect(unexpectedErrors(consoleErrors)).toEqual([])
    fs.rmSync(mock.state.agentFile, { force: true })
  }, 60000)

  it('完全访问 + 沙箱可用：普通命令仍 permission:full 自动放行（full 档行为不变）', async () => {
    const { win, mock, userData, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    seedSandbox(userData)
    const workspaceDir = path.join(process.cwd(), 'workspace')
    mock.state.agentFile = path.join(workspaceDir, 'sandbox-p2-full.txt')
    mock.state.agentCommand = true
    await win.evaluate(() => window.api.settings.set('agentCommandSandbox', 'on'))

    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /完全访问/ }).click()
    await win.getByTestId('chat-input').fill('把结果写入文件')
    await win.keyboard.press('Enter')

    // 全程无确认卡：write_file 免确认 + run_command 免确认（full 档语义与沙箱无关）
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })
    expect(await win.getByRole('dialog').count()).toBe(0)

    await openAgentRuns(win)
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：permission:full').first().waitFor({ timeout: 15000 })
    await win.getByText('沙箱内').first().waitFor({ timeout: 15000 })
    expect(unexpectedErrors(consoleErrors)).toEqual([])
    fs.rmSync(mock.state.agentFile, { force: true })
  }, 60000)

  it('完全访问 + 联网档：联网命令免确认直跑（路由联网账号，端口级放行档）', async () => {
    const { win, mock, userData, consoleErrors } = ctx
    await setupProviderAndKey(win, mock.url, 'sk-good')
    seedSandbox(userData)
    const workspaceDir = path.join(process.cwd(), 'workspace')
    mock.state.agentFile = path.join(workspaceDir, 'sandbox-p3-net.txt')
    mock.state.agentCommand = true
    mock.state.agentCommandText = 'curl --version'
    await win.evaluate(() => window.api.settings.set('agentCommandSandbox', 'on'))
    await win.evaluate(() => window.api.settings.set('agentCommandSandboxNet', 'on'))

    await win.getByTestId('nav-chat').click()
    await win.getByTestId('new-conv').click()
    await win.getByTestId('agent-toggle').click()
    await win.getByRole('menuitemradio', { name: /完全访问/ }).click()
    await win.getByTestId('chat-input').fill('查一下版本')
    await win.keyboard.press('Enter')

    // 全程无确认卡：联网档可用时联网命令降回 side_effect，full 档自动放行
    await win.getByText('文件已写入，任务完成。').waitFor({ timeout: 45000 })
    expect(await win.getByRole('dialog').count()).toBe(0)

    await openAgentRuns(win)
    await win.getByTestId('agent-run').click()
    await win.getByText('确认方式：permission:full').first().waitFor({ timeout: 15000 })
    await win.getByText('沙箱内').first().waitFor({ timeout: 15000 })
    expect(unexpectedErrors(consoleErrors)).toEqual([])
    fs.rmSync(mock.state.agentFile, { force: true })
  }, 60000)
})
