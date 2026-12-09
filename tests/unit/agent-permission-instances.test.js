// 四级权限实例集：用真实工具注册表与真实运行循环验证「落地方案 §4.2 裁定矩阵」。
// A 组以文档矩阵为独立预言机遍历 72 个工具 × 4 种模式（不经由 decideToolPermission 推导期望值）；
// B 组走 startAgentRun 真实循环 + mock 网关，验证 decide() 消费层：检查顺序、审计字段、
// 审批卡的出现与收场、旧值/未知值归一、mandate 求交、以及目录 guard 与权限层的独立性。
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as agent from '../../electron/main/agent'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')
const dbm = require('../../electron/store/db')
const repos = require('../../electron/store/repos')
const { defineTools } = require('../../electron/main/agent/tools')
const permission = require('../../electron/main/agent/permission')
const guard = require('../../electron/main/agent/guard')
const cp = require('node:child_process')
const { resetUsability } = require('../../electron/main/agent/sandbox/executor')
const sandboxPaths = require('../../electron/main/agent/sandbox/paths')

const MODES = ['plan', 'confirm', 'autonomous', 'full']
const DESTRUCTIVE_CMD = 'Remove-Item -Recurse -Force C:\\data'

// ---------------------------------------------------------------------------
// A. 纯判定：注册表 × 模式，期望值直接抄自落地方案 §4.2 的表格
// ---------------------------------------------------------------------------
const ORACLE = {
  readonly: { plan: 'auto', confirm: 'auto', autonomous: 'auto', full: 'auto' },
  routine: { plan: 'deny', confirm: 'confirm', autonomous: 'auto', full: 'auto' },
  side_effect: { plan: 'deny', confirm: 'confirm', autonomous: 'confirm', full: 'auto' },
  destructive: { plan: 'deny', confirm: 'confirm', autonomous: 'confirm', full: 'confirm' },
  run_plan_confirm: { plan: 'deny', confirm: 'confirm', autonomous: 'confirm', full: 'confirm' }
}
const expectedFor = (name, risk, mode) =>
  (name === 'run_plan_confirm' ? ORACLE.run_plan_confirm : ORACLE[risk])[mode]

const noOpCtx = new Proxy(
  {},
  {
    get: (_, key) => (key === 'then' || key === 'authorizedDirs' ? undefined : () => ({})),
    has: () => true
  }
)
const registry = defineTools(noOpCtx)

describe('A. 裁定矩阵（落地方案 §4.2）', () => {
  it('注册表工具数由风险分布决定，风险值只取四个合法等级', () => {
    // 不写死总数：新增工具时这里不该成为第二个"真实来源"。
    // 真正要守住的是"每个工具的风险值合法"，以及下面的逐格矩阵一致。
    expect(registry.length).toBeGreaterThan(60)
    for (const t of registry) expect(permission.RISK_LEVELS).toContain(t.risk)
    const names = registry.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it(`全部 ${registry.length} 个工具 × 4 种模式的判定与文档矩阵逐格一致`, () => {
    const mismatches = []
    for (const t of registry) {
      for (const mode of MODES) {
        const got = permission.decideToolPermission({
          permission: mode,
          toolName: t.name,
          riskLevel: t.risk
        })
        if (got !== expectedFor(t.name, t.risk, mode))
          mismatches.push(
            `${t.name}(${t.risk})@${mode}: got ${got}, want ${expectedFor(t.name, t.risk, mode)}`
          )
      }
    }
    expect(mismatches).toEqual([])
  })

  it('各模式的可直接执行数由风险分布推导，且单调不减', () => {
    // 期望值不写死：按"该模式下判定为 auto 的工具"直接计数，
    // 但断言四种模式之间存在明确关系（放行范围只增不减），这才是文档矩阵的实质。
    const autoCount = (mode) =>
      registry.filter(
        (t) =>
          permission.decideToolPermission({
            permission: mode,
            toolName: t.name,
            riskLevel: t.risk
          }) === 'auto'
      ).length
    const counts = MODES.map(autoCount)
    expect(counts[0]).toBe(counts[1])
    expect(counts[1]).toBeLessThanOrEqual(counts[2])
    expect(counts[2]).toBeLessThanOrEqual(counts[3])
    // 完全访问下除 run_plan_confirm 外全部可执行
    expect(counts[3]).toBe(registry.length - 1)
  })

  it('自主模式放行全部 routine 工具，side_effect/destructive 仍需确认', () => {
    const verdict = (mode, t) =>
      permission.decideToolPermission({ permission: mode, toolName: t.name, riskLevel: t.risk })
    // 不再按名字列清单：真正要守住的是"自主模式恰好放行 routine"，
    // 这样新增工具时不会因为忘了改清单而误报。
    const newlyAuto = registry
      .filter((t) => verdict('confirm', t) === 'confirm' && verdict('autonomous', t) === 'auto')
      .map((t) => t.name)
      .sort()
    const routines = registry
      .filter((t) => t.risk === 'routine' && t.name !== 'run_plan_confirm')
      .map((t) => t.name)
      .sort()
    expect(newlyAuto).toEqual(routines)
    // 画布/草图工具里，建/改/摆放类是 routine，删除与撤销重做是 side_effect
    for (const name of [
      'artifact_create',
      'artifact_place',
      'artifact_set',
      'canvas_add_frame',
      'canvas_add_text',
      'canvas_add_image',
      'canvas_move',
      'canvas_resize',
      'canvas_duplicate',
      'canvas_page'
    ]) {
      const tool = registry.find((t) => t.name === name)
      expect(tool, name).toBeTruthy()
      expect(tool.risk, name).toBe('routine')
    }
    for (const name of ['canvas_remove', 'canvas_undo', 'canvas_redo', 'preview_start']) {
      expect(registry.find((t) => t.name === name).risk, name).toBe('side_effect')
    }
    expect(registry.filter((t) => verdict('full', t) === 'confirm').map((t) => t.name)).toEqual([
      'run_plan_confirm'
    ])
  })

  it('破坏性命令经 escalateRisk 升到 destructive：完全访问也要确认，计划模式拒绝', () => {
    expect(guard.escalateRisk('run_command', { command: DESTRUCTIVE_CMD }, 'side_effect')).toBe(
      'destructive'
    )
    expect(guard.escalateRisk('run_command', { command: 'Write-Output ok' }, 'side_effect')).toBe(
      'side_effect'
    )
    for (const mode of MODES) {
      expect(
        permission.decideToolPermission({
          permission: mode,
          toolName: 'run_command',
          riskLevel: 'destructive'
        })
      ).toBe(mode === 'plan' ? 'deny' : 'confirm')
    }
  })

  it('旧值、未知值与原型键一律按 confirm 处理，readonly 旧值按 plan', () => {
    for (const value of [
      'default',
      'FULL',
      '',
      'yolo',
      'constructor',
      '__proto__',
      null,
      undefined,
      0,
      {}
    ]) {
      expect(permission.normalizePermission(value)).toBe('confirm')
      expect(
        permission.decideToolPermission({
          permission: value,
          toolName: 'write_file',
          riskLevel: 'routine'
        })
      ).toBe('confirm')
    }
    expect(permission.normalizePermission('readonly')).toBe('plan')
    expect(
      permission.decideToolPermission({
        permission: 'readonly',
        toolName: 'write_file',
        riskLevel: 'routine'
      })
    ).toBe('deny')
  })

  it('求交只收紧不放宽，且任一侧非法都不会放宽', () => {
    expect(permission.stricterPermission('full', 'plan')).toBe('plan')
    expect(permission.stricterPermission('plan', 'full')).toBe('plan')
    expect(permission.stricterPermission('autonomous', 'default')).toBe('confirm')
    expect(permission.stricterPermission('full', 'garbage')).toBe('confirm')
    expect(permission.stricterPermission(undefined, 'full')).toBe('confirm')
  })
})

// ---------------------------------------------------------------------------
// B. 流程实例：真实循环 + mock 网关
// ---------------------------------------------------------------------------
let originalElectron
let db
let workDir
let outsideDir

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

// 按顺序回放的模型：每一轮模型调用取一个脚本项，最后一项重复（收尾正文）。
function scripted(...turns) {
  let i = 0
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, opts) => {
    JSON.parse(opts.body)
    return turns[Math.min(i++, turns.length - 1)]
  })
}

const callsOf = (runId, name) => repos.getRunCalls(db, runId).filter((c) => c.tool === name)
const pendingApproval = () =>
  db.prepare('SELECT * FROM agent_approvals WHERE status=?').get('pending')
const approve = (allow, scope = 'once') =>
  agent.respondConfirm({ requestId: pendingApproval().approval_id, allow, scope })

beforeEach(() => {
  originalElectron = require.cache[electronPath].exports
  require.cache[electronPath].exports = {
    app: { getPath: () => tmpdir(), getAppPath: () => tmpdir() }
  }
  db = dbm.open(':memory:')
  // 独立会话授权目录 = 内置公共目录（stub 的 getAppPath 指向系统临时目录 → tmpdir/workspace）
  workDir = path.join(tmpdir(), 'workspace')
  fs.mkdirSync(workDir, { recursive: true })
  outsideDir = fs.mkdtempSync(path.join(tmpdir(), 'miniagent-perm-outside-'))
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
  for (const dir of [workDir, outsideDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 文件占用偶发，留给系统清理
    }
  }
})

const seedConversation = (permissionMode) =>
  repos.createConversation(db, { title: '权限实例', permission: permissionMode }).id

const waitDone = (runId) =>
  expect.poll(() => agent.getRunStatus(runId).status, { timeout: 15000 }).toBe('done')
const waitPending = (name) =>
  expect.poll(() => pendingApproval()?.tool, { timeout: 15000 }).toBe(name)

describe('B. 命令策略', () => {
  it('用户 allow 规则在自主模式下免确认，并落策略审计字段', async () => {
    repos.setSetting(
      db,
      'agentExecPolicy',
      JSON.stringify({
        rules: [{ id: 'allow-status', match: ['git', 'status'], decision: 'allow' }]
      })
    )
    const cid = seedConversation('autonomous')
    scripted(
      response({ tool_calls: [tool('run_command', { command: 'git status' })] }),
      response({ content: '完成。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '查看状态',
      permission: 'autonomous'
    })
    await waitDone(run.runId)

    expect(pendingApproval()).toBeUndefined()
    const call = callsOf(run.runId, 'run_command')[0]
    expect(call.confirmed_by).toBe('permission:autonomous')
    expect(call.policy_rule_id).toBe('allow-status')
    expect(call.policy_decision).toBe('allow')
    expect(call.parse_status).toBe('ok')
  }, 20000)

  it('forbidden 规则直接拒绝，不执行也不弹卡', async () => {
    repos.setSetting(
      db,
      'agentExecPolicy',
      JSON.stringify({
        rules: [
          {
            id: 'deny-status',
            match: ['git', 'status'],
            decision: 'forbidden',
            justification: '测试禁止'
          }
        ]
      })
    )
    const cid = seedConversation('full')
    scripted(
      response({ tool_calls: [tool('run_command', { command: 'git status' })] }),
      response({ content: '收到。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '查看状态',
      permission: 'full'
    })
    await waitDone(run.runId)

    expect(pendingApproval()).toBeUndefined()
    const call = callsOf(run.runId, 'run_command')[0]
    expect(call.confirmed_by).toBe('policy:deny-status')
    expect(call.policy_decision).toBe('forbidden')
    expect(call.error).toContain('测试禁止')
  }, 20000)
})

describe('B. 路径权限升级', () => {
  it('写入被拒后可申请一次性路径权限，批准后同一 Run 内重试成功', async () => {
    const cid = seedConversation('autonomous')
    const target = path.join(outsideDir, 'granted.txt')
    scripted(
      response({ tool_calls: [tool('write_file', { path: target, content: 'x' })] }),
      response({
        tool_calls: [
          tool('request_permission', {
            kind: 'path',
            path: outsideDir,
            reason: '导出目录不在授权范围'
          })
        ]
      }),
      response({ tool_calls: [tool('write_file', { path: target, content: 'x' })] }),
      response({ content: '完成。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写导出目录',
      permission: 'autonomous'
    })
    await waitPending('permission:path')
    expect(approve(true, 'session')).toBe(true)
    await waitDone(run.runId)

    const writes = callsOf(run.runId, 'write_file')
    expect(writes).toHaveLength(2)
    expect(writes[0].error).toContain('授权目录')
    expect(writes[1].error).toBeNull()
    expect(fs.readFileSync(target, 'utf8')).toBe('x')
    expect(callsOf(run.runId, 'request_permission')[0].error).toBeNull()

    // 同一会话的后续 Run 直接继承 session 作用域路径授权，不再弹卡。
    scripted(
      response({ tool_calls: [tool('write_file', { path: target, content: 'y' })] }),
      response({ content: '完成。' })
    )
    const run2 = await agent.startAgentRun({
      conversationId: cid,
      goal: '再次写导出目录',
      permission: 'autonomous'
    })
    await waitDone(run2.runId)
    expect(pendingApproval()).toBeUndefined()
    expect(callsOf(run2.runId, 'write_file')[0].error).toBeNull()
    expect(fs.readFileSync(target, 'utf8')).toBe('y')
  }, 20000)
})

describe('B. 计划模式', () => {
  it('只读工具直接执行，随后写入被硬拒绝并落 permission:plan 审计', async () => {
    fs.writeFileSync(path.join(workDir, 'notes.txt'), 'hello', 'utf8')
    const cid = seedConversation('plan')
    scripted(
      response({ tool_calls: [tool('read_file', { path: path.join(workDir, 'notes.txt') })] }),
      response({
        tool_calls: [tool('write_file', { path: path.join(workDir, 'b.txt'), content: 'x' })]
      }),
      response({ content: '只做分析，不修改文件。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '读后写',
      permission: 'plan'
    })
    await waitDone(run.runId)

    expect(pendingApproval()).toBeUndefined()
    const read = callsOf(run.runId, 'read_file')[0]
    const write = callsOf(run.runId, 'write_file')[0]
    expect(read.confirmed_by).toBe('auto')
    expect(read.error).toBeNull()
    expect(read.result).toContain('hello')
    expect(write.confirmed_by).toBe('permission:plan')
    expect(write.error).toBe('授权拒绝: 计划模式不允许产生副作用的操作')
    expect(fs.existsSync(path.join(workDir, 'b.txt'))).toBe(false)
  }, 20000)

  it('普通命令与破坏性命令都被拒绝，不弹卡', async () => {
    const cid = seedConversation('plan')
    scripted(
      response({ tool_calls: [tool('run_command', { command: 'Write-Output ok' })] }),
      response({ tool_calls: [tool('run_command', { command: DESTRUCTIVE_CMD })] }),
      response({ content: '不会执行命令。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '跑命令',
      permission: 'plan'
    })
    await waitDone(run.runId)

    const calls = callsOf(run.runId, 'run_command')
    expect(calls.map((c) => c.confirmed_by)).toEqual(['permission:plan', 'permission:plan'])
    expect(calls.map((c) => c.risk_level)).toEqual(['side_effect', 'destructive'])
    expect(db.prepare('SELECT COUNT(*) AS c FROM agent_approvals').get().c).toBe(0)
  }, 20000)
})

describe('B. 变更前确认', () => {
  it('拒绝：不落盘、审计记 rejected、模型收到「用户拒绝」后正常收尾', async () => {
    const cid = seedConversation('confirm')
    const target = path.join(workDir, 'rejected.txt')
    scripted(
      response({ tool_calls: [tool('write_file', { path: target, content: 'x' })] }),
      response({ content: '已取消。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写文件',
      permission: 'confirm'
    })
    await waitPending('write_file')
    expect(pendingApproval().risk_level).toBe('routine')
    expect(approve(false)).toBe(true)
    await waitDone(run.runId)

    // 用户拒绝不写执行日志（落地方案 §5.4 只要求计划模式拒绝落 agent_tool_calls）；
    // 拒绝审计在审批表。无 ledger 行也钉住了「工具从未执行」。
    expect(callsOf(run.runId, 'write_file')).toEqual([])
    const decided = db.prepare('SELECT status, decided_by, tool FROM agent_approvals').get()
    expect(decided.status).toBe('rejected')
    expect(decided.decided_by).toBe('desktop')
    expect(decided.tool).toBe('write_file')
    expect(fs.existsSync(target)).toBe(false)
    expect(repos.getConversation(db, cid).permission).toBe('confirm')
  }, 20000)

  it('允许：落盘并由 desktop 记为确认来源', async () => {
    const cid = seedConversation('confirm')
    const target = path.join(workDir, 'approved.txt')
    scripted(
      response({ tool_calls: [tool('write_file', { path: target, content: 'ok' })] }),
      response({ content: '已写入。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写文件',
      permission: 'confirm'
    })
    await waitPending('write_file')
    expect(approve(true)).toBe(true)
    await waitDone(run.runId)

    const call = callsOf(run.runId, 'write_file')[0]
    expect(call.confirmed_by).toBe('desktop')
    expect(call.error).toBeNull()
    expect(fs.readFileSync(target, 'utf8')).toBe('ok')
  }, 20000)

  it('只读工具不弹卡；同一运行里每个副作用工具各自弹一张卡', async () => {
    const cid = seedConversation('confirm')
    scripted(
      response({ tool_calls: [tool('list_dir', { path: workDir })] }),
      response({
        tool_calls: [tool('write_file', { path: path.join(workDir, '1.txt'), content: '1' })]
      }),
      response({
        tool_calls: [
          tool('edit_file', { path: path.join(workDir, '1.txt'), oldText: '1', newText: '2' })
        ]
      }),
      response({ content: '完成。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '多个写操作',
      permission: 'confirm'
    })
    await waitPending('write_file')
    expect(approve(true)).toBe(true)
    await waitPending('edit_file')
    expect(approve(true)).toBe(true)
    await waitDone(run.runId)

    expect(callsOf(run.runId, 'list_dir')[0].confirmed_by).toBe('auto')
    expect(callsOf(run.runId, 'write_file')[0].confirmed_by).toBe('desktop')
    expect(callsOf(run.runId, 'edit_file')[0].confirmed_by).toBe('desktop')
    expect(fs.readFileSync(path.join(workDir, '1.txt'), 'utf8')).toBe('2')
  }, 30000)
})

describe('B. 自主模式', () => {
  it('破坏性命令升为 destructive 并弹卡，拒绝后不执行', async () => {
    const cid = seedConversation('autonomous')
    scripted(
      response({ tool_calls: [tool('run_command', { command: DESTRUCTIVE_CMD })] }),
      response({ content: '已放弃。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '删目录',
      permission: 'autonomous'
    })
    await waitPending('run_command')
    expect(pendingApproval().risk_level).toBe('destructive')
    expect(approve(false)).toBe(true)
    await waitDone(run.runId)

    // 拒绝 ⇒ 命令从未执行：无 ledger 行，审计在审批表
    expect(callsOf(run.runId, 'run_command')).toEqual([])
    const decided = db.prepare('SELECT status, decided_by, tool FROM agent_approvals').get()
    expect(decided.status).toBe('rejected')
    expect(decided.decided_by).toBe('desktop')
    expect(decided.tool).toBe('run_command')
  }, 20000)

  it('剪贴板写入与打开网址在自主模式下仍需确认', async () => {
    const cid = seedConversation('autonomous')
    scripted(
      response({ tool_calls: [tool('open_url', { url: 'https://example.com' })] }),
      response({ content: '未打开。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '打开网页',
      permission: 'autonomous'
    })
    await waitPending('open_url')
    expect(approve(false)).toBe(true)
    await waitDone(run.runId)
    expect(callsOf(run.runId, 'open_url')).toEqual([])
    expect(db.prepare('SELECT status FROM agent_approvals').get().status).toBe('rejected')
  }, 20000)

  it('权限层放行不等于目录 guard 放行：授权目录外的写入按 autonomous 放行后被 guard 拒绝', async () => {
    const cid = seedConversation('autonomous')
    const target = path.join(outsideDir, 'outside.txt')
    scripted(
      response({ tool_calls: [tool('write_file', { path: target, content: 'x' })] }),
      response({ content: '无法写入。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写到目录外',
      permission: 'autonomous'
    })
    await waitDone(run.runId)

    expect(pendingApproval()).toBeUndefined()
    const call = callsOf(run.runId, 'write_file')[0]
    expect(call.confirmed_by).toBe('permission:autonomous')
    expect(call.error).toContain('路径不在授权目录内')
    expect(fs.existsSync(target)).toBe(false)
  }, 20000)
})

describe('B. 完全访问', () => {
  it('破坏性命令仍然弹卡（唯一例外之外的硬边界），拒绝后不执行', async () => {
    const cid = seedConversation('full')
    scripted(
      response({ tool_calls: [tool('run_command', { command: DESTRUCTIVE_CMD })] }),
      response({ content: '已放弃。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '删目录',
      permission: 'full'
    })
    await waitPending('run_command')
    expect(pendingApproval().risk_level).toBe('destructive')
    expect(approve(false)).toBe(true)
    await waitDone(run.runId)
    // 拒绝 ⇒ 命令从未执行：无 ledger 行，审计在审批表
    expect(callsOf(run.runId, 'run_command')).toEqual([])
    expect(db.prepare('SELECT status, decided_by FROM agent_approvals').get()).toMatchObject({
      status: 'rejected',
      decided_by: 'desktop'
    })
  }, 20000)

  it('run_plan_confirm 在完全访问下仍然弹卡（该工具仅在集群运行注册，故用 cluster 启动）', async () => {
    const cid = seedConversation('full')
    scripted(
      response({ tool_calls: [tool('run_plan_confirm', { planId: 'no-such-plan', etag: 'x' })] }),
      response({ content: '未确认计划。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '确认计划',
      permission: 'full',
      cluster: true
    })
    await waitPending('run_plan_confirm')
    expect(approve(false)).toBe(true)
    await waitDone(run.runId)
    expect(callsOf(run.runId, 'run_plan_confirm')).toEqual([])
    expect(db.prepare('SELECT status, tool FROM agent_approvals').get()).toMatchObject({
      status: 'rejected',
      tool: 'run_plan_confirm'
    })
  }, 20000)
})

describe('B. 入口归一与求交', () => {
  it('旧值 default 按变更前确认运行，并写回归一化后的 confirm', async () => {
    const cid = seedConversation('default')
    const target = path.join(workDir, 'legacy.txt')
    scripted(
      response({ tool_calls: [tool('write_file', { path: target, content: 'x' })] }),
      response({ content: '完成。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写文件',
      permission: 'default'
    })
    await waitPending('write_file')
    expect(approve(true)).toBe(true)
    await waitDone(run.runId)
    expect(callsOf(run.runId, 'write_file')[0].confirmed_by).toBe('desktop')
    expect(repos.getConversation(db, cid).permission).toBe('confirm')
  }, 20000)

  it('旧值 readonly 按计划模式运行，并写回归一化后的 plan', async () => {
    const cid = seedConversation('readonly')
    scripted(
      response({
        tool_calls: [tool('write_file', { path: path.join(workDir, 'a.txt'), content: 'x' })]
      }),
      response({ content: '只分析。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写文件',
      permission: 'readonly'
    })
    await waitDone(run.runId)
    expect(callsOf(run.runId, 'write_file')[0].confirmed_by).toBe('permission:plan')
    expect(repos.getConversation(db, cid).permission).toBe('plan')
  }, 20000)

  it('未知值按变更前确认运行，不放宽', async () => {
    const cid = seedConversation('confirm')
    scripted(
      response({
        tool_calls: [tool('write_file', { path: path.join(workDir, 'a.txt'), content: 'x' })]
      }),
      response({ content: '完成。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写文件',
      permission: 'yolo'
    })
    await waitPending('write_file')
    expect(approve(true)).toBe(true)
    await waitDone(run.runId)
    expect(callsOf(run.runId, 'write_file')[0].confirmed_by).toBe('desktop')
    expect(repos.getConversation(db, cid).permission).toBe('confirm')
  }, 20000)

  it('会话权限 full 但 mandate 为 plan：有效权限收紧到 plan，写入被拒绝', async () => {
    const cid = seedConversation('full')
    scripted(
      response({
        tool_calls: [tool('write_file', { path: path.join(workDir, 'a.txt'), content: 'x' })]
      }),
      response({ content: '只分析。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写文件',
      permission: 'full',
      mandate: {
        permissionMode: 'plan',
        allowedTools: ['write_file', 'read_file'],
        authorizedDirs: { read: [workDir], write: [workDir] }
      }
    })
    await waitDone(run.runId)
    expect(callsOf(run.runId, 'write_file')[0].confirmed_by).toBe('permission:plan')
    expect(repos.getConversation(db, cid).permission).toBe('plan')
  }, 20000)

  it('会话权限 plan 且 mandate 为 full：仍按 plan，子任务不能借 mandate 提权', async () => {
    const cid = seedConversation('plan')
    scripted(
      response({
        tool_calls: [tool('write_file', { path: path.join(workDir, 'a.txt'), content: 'x' })]
      }),
      response({ content: '只分析。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '写文件',
      permission: 'plan',
      mandate: {
        permissionMode: 'full',
        allowedTools: ['write_file', 'read_file'],
        authorizedDirs: { read: [workDir], write: [workDir] }
      }
    })
    await waitDone(run.runId)
    expect(callsOf(run.runId, 'write_file')[0].confirmed_by).toBe('permission:plan')
    expect(repos.getConversation(db, cid).permission).toBe('plan')
  }, 20000)
})

describe('C. 沙箱阶段 0（出界预判与环境白名单，引入方案 §3.1/§3.3）', () => {
  it('完全访问：联网命令经出界预判升为 destructive 并弹确认卡，批准后执行', async () => {
    const cid = seedConversation('full')
    scripted(
      response({ tool_calls: [tool('run_command', { command: 'curl --version' })] }),
      response({ content: '完成。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '查版本',
      permission: 'full'
    })
    await waitPending('run_command')
    expect(pendingApproval().risk_level).toBe('destructive')
    expect(approve(true)).toBe(true)
    await waitDone(run.runId)
    const call = callsOf(run.runId, 'run_command')[0]
    expect(call.confirmed_by).toBe('desktop')
    // 台账记工具声明风险级（side_effect），升级后的档位落在审批表——与既有审计语义一致
    expect(call.risk_level).toBe('side_effect')
    expect(db.prepare('SELECT risk_level FROM agent_approvals').get().risk_level).toBe(
      'destructive'
    )
    expect(call.error).toBeNull()
    expect(String(call.result)).toBeTruthy()
  }, 20000)

  it('完全访问：普通命令仍免确认，子进程环境不携带非白名单变量', async () => {
    process.env.MINIAGENT_SANDBOX_TEST_MARKER = 'leak-marker-123'
    try {
      const cid = seedConversation('full')
      scripted(
        response({
          tool_calls: [
            tool('run_command', {
              command: 'Write-Output marker=$env:MINIAGENT_SANDBOX_TEST_MARKER'
            })
          ]
        }),
        response({ content: '完成。' })
      )
      const run = await agent.startAgentRun({
        conversationId: cid,
        goal: '读环境',
        permission: 'full'
      })
      await waitDone(run.runId)
      const call = callsOf(run.runId, 'run_command')[0]
      expect(call.confirmed_by).toBe('permission:full')
      expect(call.error).toBeNull()
      expect(String(call.result)).not.toContain('leak-marker-123')
    } finally {
      delete process.env.MINIAGENT_SANDBOX_TEST_MARKER
    }
  }, 20000)

  it('命令沙箱启用但未安装（fail closed）：完全访问的普通命令也升 destructive 弹卡，拒绝后不执行', async () => {
    repos.setSetting(db, 'agentCommandSandbox', 'on')
    const cid = seedConversation('full')
    scripted(
      response({ tool_calls: [tool('run_command', { command: 'Write-Output ok' })] }),
      response({ content: '已放弃。' })
    )
    const run = await agent.startAgentRun({
      conversationId: cid,
      goal: '跑命令',
      permission: 'full'
    })
    await waitPending('run_command')
    // 沙箱期望开启但不可用：普通命令（Write-Output）不弹免确认直跑，而是升档弹卡
    expect(pendingApproval().risk_level).toBe('destructive')
    expect(approve(false)).toBe(true)
    await waitDone(run.runId)
    // 拒绝 ⇒ 命令从未执行（无台账行）；决定记录在审批表
    expect(callsOf(run.runId, 'run_command')).toEqual([])
    const decided = db.prepare('SELECT status, decided_by FROM agent_approvals').get()
    expect(decided).toMatchObject({ status: 'rejected', decided_by: 'desktop' })
  }, 20000)

  // 阶段 2：构造「沙箱已安装且账号在线」的假就绪态（文件三件套 + stub 探测与 helper 协议）
  function seedSandboxFiles() {
    const dir = sandboxPaths.sandboxDir()
    fs.mkdirSync(dir, { recursive: true })
    const helperFile = sandboxPaths.helperPath()
    const pwFile = sandboxPaths.passwordFile()
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    // 联网档可用性要求防火墙已升级到回环代理（setup-result 带 proxyPort）；
    // 不能依赖其他测试文件遗留的临时文件，否则本文件单独运行时必挂。
    fs.writeFileSync(
      sandboxPaths.setupResultFile(),
      JSON.stringify({ ok: true, proxyPort: sandboxPaths.NET_PROXY_PORT })
    )
    try {
      fs.mkdirSync(sandboxPaths.SWAP_DIR, { recursive: true })
    } catch {
      // 非管理员建不了交换目录时依赖既有目录
    }
    return { helperFile, pwFile }
  }
  function cleanupSandboxFiles(helperFile, pwFile) {
    try {
      fs.rmSync(helperFile, { force: true })
      fs.rmSync(pwFile, { force: true })
      fs.rmSync(sandboxPaths.setupResultFile(), { force: true })
    } finally {
      resetUsability()
    }
  }
  function stubSandboxRuntime() {
    // 账号探测（net user）与 icacls 全部返回成功
    vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    // helper 协议应答：OK 0 0 <base64('sandbox-ok')>
    vi.spyOn(cp, 'execFile').mockImplementation((_file, _args, _opts, cb) => {
      const b64 = Buffer.from('sandbox-ok', 'utf8').toString('base64')
      queueMicrotask(() => cb(null, `OK 0 0 ${b64}`))
      return { pid: 4242, once: () => {}, on: () => {}, kill: () => {}, killed: false }
    })
  }

  it('阶段 2 语义切换：变更前确认模式下沙箱可用时普通命令免确认，台账记 sandbox=1', async () => {
    repos.setSetting(db, 'agentCommandSandbox', 'on')
    const { helperFile, pwFile } = seedSandboxFiles()
    stubSandboxRuntime()
    try {
      const cid = seedConversation('confirm')
      scripted(
        response({ tool_calls: [tool('run_command', { command: 'Write-Output ok' })] }),
        response({ content: '完成。' })
      )
      const run = await agent.startAgentRun({
        conversationId: cid,
        goal: '跑命令',
        permission: 'confirm'
      })
      await waitDone(run.runId)
      const call = callsOf(run.runId, 'run_command')[0]
      // 沙箱可用：不弹确认卡（无审批行）；确认来源记 sandbox；执行标记与输出走沙箱通道
      expect(db.prepare('SELECT COUNT(*) AS n FROM agent_approvals').get().n).toBe(0)
      expect(call.confirmed_by).toBe('sandbox')
      expect(call.sandbox).toBe(1)
      expect(String(call.result)).toContain('sandbox-ok')
    } finally {
      cleanupSandboxFiles(helperFile, pwFile)
    }
  }, 20000)

  it('阶段 2：完全访问档语义不变——沙箱可用时普通命令仍 permission:full 自动放行', async () => {
    repos.setSetting(db, 'agentCommandSandbox', 'on')
    const { helperFile, pwFile } = seedSandboxFiles()
    stubSandboxRuntime()
    try {
      const cid = seedConversation('full')
      scripted(
        response({ tool_calls: [tool('run_command', { command: 'Write-Output ok' })] }),
        response({ content: '完成。' })
      )
      const run = await agent.startAgentRun({
        conversationId: cid,
        goal: '跑命令',
        permission: 'full'
      })
      await waitDone(run.runId)
      const call = callsOf(run.runId, 'run_command')[0]
      expect(call.confirmed_by).toBe('permission:full')
      expect(call.sandbox).toBe(1)
      expect(String(call.result)).toContain('sandbox-ok')
    } finally {
      cleanupSandboxFiles(helperFile, pwFile)
    }
  }, 20000)

  it('阶段 2：沙箱可用时破坏性命令仍逐次确认（免确认语义不覆盖 destructive）', async () => {
    repos.setSetting(db, 'agentCommandSandbox', 'on')
    const { helperFile, pwFile } = seedSandboxFiles()
    stubSandboxRuntime()
    try {
      const cid = seedConversation('autonomous')
      scripted(
        response({ tool_calls: [tool('run_command', { command: DESTRUCTIVE_CMD })] }),
        response({ content: '已放弃。' })
      )
      const run = await agent.startAgentRun({
        conversationId: cid,
        goal: '删目录',
        permission: 'autonomous'
      })
      await waitPending('run_command')
      expect(pendingApproval().risk_level).toBe('destructive')
      expect(approve(false)).toBe(true)
      await waitDone(run.runId)
      expect(callsOf(run.runId, 'run_command')).toEqual([])
    } finally {
      cleanupSandboxFiles(helperFile, pwFile)
    }
  }, 20000)

  it('阶段 3 联网档：联网预判命中的命令在确认模式下免确认直跑（路由联网账号）', async () => {
    repos.setSetting(db, 'agentCommandSandbox', 'on')
    repos.setSetting(db, 'agentCommandSandboxNet', 'on')
    const { helperFile, pwFile } = seedSandboxFiles()
    stubSandboxRuntime()
    try {
      const cid = seedConversation('confirm')
      scripted(
        response({ tool_calls: [tool('run_command', { command: 'curl --version' })] }),
        response({ content: '完成。' })
      )
      const run = await agent.startAgentRun({
        conversationId: cid,
        goal: '查版本',
        permission: 'confirm'
      })
      await waitDone(run.runId)
      const call = callsOf(run.runId, 'run_command')[0]
      // 联网档可用：不弹卡（无审批行），确认来源 sandbox，执行标记 sandbox=1
      expect(db.prepare('SELECT COUNT(*) AS n FROM agent_approvals').get().n).toBe(0)
      expect(call.confirmed_by).toBe('sandbox')
      expect(call.sandbox).toBe(1)
      expect(String(call.result)).toContain('sandbox-ok')
    } finally {
      cleanupSandboxFiles(helperFile, pwFile)
    }
  }, 20000)

  it('阶段 3 联网档：联网账号不可用时联网命令保持 destructive 逐次确认', async () => {
    repos.setSetting(db, 'agentCommandSandbox', 'on')
    repos.setSetting(db, 'agentCommandSandboxNet', 'on')
    const { helperFile, pwFile } = seedSandboxFiles()
    stubSandboxRuntime()
    // 联网账号探测失败（net user 非 0），离线账号正常
    vi.spyOn(cp, 'spawnSync').mockImplementation((_exe, args) => {
      const name = Array.isArray(args) ? args[1] : ''
      return name === 'MiniAgentSandboxNet' ? { status: 2 } : { status: 0 }
    })
    try {
      const cid = seedConversation('confirm')
      scripted(
        response({ tool_calls: [tool('run_command', { command: 'curl --version' })] }),
        response({ content: '已放弃。' })
      )
      const run = await agent.startAgentRun({
        conversationId: cid,
        goal: '查版本',
        permission: 'confirm'
      })
      await waitPending('run_command')
      expect(pendingApproval().risk_level).toBe('destructive')
      expect(approve(false)).toBe(true)
      await waitDone(run.runId)
      expect(callsOf(run.runId, 'run_command')).toEqual([])
    } finally {
      cleanupSandboxFiles(helperFile, pwFile)
    }
  }, 20000)

  it('阶段 3 联网档：联网档不改写破坏性命令的黑名单裁定（Remove-Item 仍弹卡）', async () => {
    repos.setSetting(db, 'agentCommandSandbox', 'on')
    repos.setSetting(db, 'agentCommandSandboxNet', 'on')
    const { helperFile, pwFile } = seedSandboxFiles()
    stubSandboxRuntime()
    try {
      const cid = seedConversation('autonomous')
      scripted(
        response({ tool_calls: [tool('run_command', { command: DESTRUCTIVE_CMD })] }),
        response({ content: '已放弃。' })
      )
      const run = await agent.startAgentRun({
        conversationId: cid,
        goal: '删目录',
        permission: 'autonomous'
      })
      await waitPending('run_command')
      expect(pendingApproval().risk_level).toBe('destructive')
      expect(approve(false)).toBe(true)
      await waitDone(run.runId)
      expect(callsOf(run.runId, 'run_command')).toEqual([])
    } finally {
      cleanupSandboxFiles(helperFile, pwFile)
    }
  }, 20000)
})
