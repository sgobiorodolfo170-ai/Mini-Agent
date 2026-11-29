// 运行级权限流程（落地方案 §5.4/§5.7）：真实工具循环 + mock 网关，
// 覆盖计划模式硬拒绝、自主/完全访问的免确认边界与会话权限写回。
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as agent from '../../electron/main/agent'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')
const dbm = require('../../electron/store/db')
const repos = require('../../electron/store/repos')

let originalElectron
let db
let workDir

function response(delta) {
  return {
    ok: true,
    status: 200,
    body: (async function* () {
      yield Buffer.from(
        'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n'
      )
    })()
  }
}

function tool(name, args) {
  return {
    index: 0,
    id: 'call-' + name,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  }
}

function mockModel(handler) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, opts) => {
    const { messages } = JSON.parse(opts.body)
    return handler(messages.at(-1))
  })
}

beforeEach(() => {
  originalElectron = require.cache[electronPath].exports
  require.cache[electronPath].exports = {
    app: { getPath: () => tmpdir(), getAppPath: () => tmpdir() }
  }
  db = dbm.open(':memory:')
  // 独立会话授权目录 = 内置公共目录（stub 的 getAppPath 指向系统临时目录 → tmpdir/workspace）
  workDir = path.join(tmpdir(), 'workspace')
  const providerId = repos.saveProvider(db, {
    name: 'Mock',
    baseUrl: 'https://mock/v1',
    models: [{ id: 'm1' }]
  })
  repos.addKey(db, {
    providerId,
    label: 'key',
    secretEnc: 'plain:' + Buffer.from('key').toString('base64')
  })
})

afterEach(async () => {
  await agent.stopAllRuns()
  dbm.close()
  require.cache[electronPath].exports = originalElectron
  vi.restoreAllMocks()
  try {
    fs.rmSync(workDir, { recursive: true, force: true })
  } catch {
    // Windows 文件占用偶发，留给系统清理
  }
})

function seedConversation(permission) {
  return repos.createConversation(db, { title: '权限流程', permission }).id
}

it('计划模式：写文件直接拒绝并落 permission:plan 审计，会话权限保持 plan', async () => {
  const cid = seedConversation('plan')
  mockModel((last) =>
    last.role === 'tool'
      ? response({ content: '计划模式只做分析，不会修改文件。' })
      : response({ tool_calls: [tool('write_file', { path: 'a.txt', content: 'x' })] })
  )
  const run = await agent.startAgentRun({ conversationId: cid, goal: '写文件', permission: 'plan' })
  await expect.poll(() => agent.getRunStatus(run.runId).status, { timeout: 15000 }).toBe('done')

  const call = repos.getRunCalls(db, run.runId)[0]
  expect(call.tool).toBe('write_file')
  expect(call.confirmed_by).toBe('permission:plan')
  expect(call.error).toBe('授权拒绝: 计划模式不允许产生副作用的操作')
  expect(db.prepare('SELECT COUNT(*) AS c FROM agent_approvals').get().c).toBe(0)
  // 运行权限写回会话（落地方案 §5.7）
  expect(repos.getConversation(db, cid).permission).toBe('plan')
}, 20000)

it('自主模式：写文件免确认直接执行，执行命令仍逐次确认', async () => {
  const cid = seedConversation('autonomous')
  mockModel((last) => {
    if (last.role === 'tool' && last.tool_call_id === 'call-write_file') {
      return response({ tool_calls: [tool('run_command', { command: 'Write-Output ok' })] })
    }
    if (last.role === 'tool') return response({ content: '完成。' })
    return response({
      tool_calls: [tool('write_file', { path: path.join(workDir, 'a.txt'), content: 'x' })]
    })
  })
  const run = await agent.startAgentRun({
    conversationId: cid,
    goal: '写文件并执行命令',
    permission: 'autonomous'
  })
  await expect
    .poll(() => db.prepare("SELECT tool FROM agent_approvals WHERE status='pending'").get(), {
      timeout: 15000
    })
    .toMatchObject({ tool: 'run_command' })
  const approval = db
    .prepare("SELECT approval_id FROM agent_approvals WHERE status='pending'")
    .get()
  expect(agent.respondConfirm({ requestId: approval.approval_id, allow: true })).toBe(true)
  await expect.poll(() => agent.getRunStatus(run.runId).status, { timeout: 15000 }).toBe('done')

  const calls = repos.getRunCalls(db, run.runId)
  const write = calls.find((c) => c.tool === 'write_file')
  const command = calls.find((c) => c.tool === 'run_command')
  expect(write.confirmed_by).toBe('permission:autonomous')
  expect(write.error).toBeNull()
  expect(command.confirmed_by).toBe('desktop')
  expect(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8')).toBe('x')
  expect(repos.getConversation(db, cid).permission).toBe('autonomous')
}, 30000)

it('完全访问：普通命令免确认直接执行', async () => {
  const cid = seedConversation('full')
  mockModel((last) =>
    last.role === 'tool'
      ? response({ content: '完成。' })
      : response({ tool_calls: [tool('run_command', { command: 'Write-Output ok' })] })
  )
  const run = await agent.startAgentRun({
    conversationId: cid,
    goal: '跑个命令',
    permission: 'full'
  })
  await expect.poll(() => agent.getRunStatus(run.runId).status, { timeout: 15000 }).toBe('done')

  const call = repos.getRunCalls(db, run.runId)[0]
  expect(call.tool).toBe('run_command')
  expect(call.confirmed_by).toBe('permission:full')
  expect(call.error).toBeNull()
  expect(db.prepare('SELECT COUNT(*) AS c FROM agent_approvals').get().c).toBe(0)
}, 20000)
