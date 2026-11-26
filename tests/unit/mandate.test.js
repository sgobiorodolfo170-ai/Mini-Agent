import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  authorizeToolCall,
  defaultSubMandate,
  intersectMandate,
  normalizeMandate,
  pathAllowed,
  requiresToolConfirmation
} from '../../electron/main/agent/mandate'

const baseMandate = (over = {}) => ({
  schemaVersion: 1,
  allowedTools: ['read_file', 'list_dir', 'write_file'],
  deniedTools: [],
  permissionMode: 'autonomous',
  authorizedDirs: { read: ['C:\\proj'], write: ['C:\\proj'] },
  limits: { maxSteps: 10, maxTokens: null },
  workspace: { mode: 'shared' },
  canDelegate: false,
  ...over
})

const tempDirs = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-mandate-'))
  tempDirs.push(dir)
  return dir
}

describe('mandate 规范化（§4.2）', () => {
  it('空 mandate 返回 null（根 Run 由应用策略处理）', () => {
    expect(normalizeMandate(null)).toBeNull()
    expect(normalizeMandate(undefined)).toBeNull()
  })

  it('allowedTools 必须是数组：空数组表示不允许任何工具', () => {
    const m = normalizeMandate({ allowedTools: [] })
    expect(m.allowedTools).toEqual([])
    const r = authorizeToolCall({ toolName: 'read_file', args: {}, mandate: m })
    expect(r.allowed).toBe(false)
    expect(r.reason).toBe('tool_not_allowed')
  })

  it('未知 permissionMode 收敛到 confirm，不放大权限', () => {
    expect(normalizeMandate({ permissionMode: 'godmode' }).permissionMode).toBe('confirm')
  })

  it('旧 readonly 权限模式迁移为 confirm', () => {
    expect(normalizeMandate({ permissionMode: 'readonly' }).permissionMode).toBe('confirm')
  })
})

describe('父子权限求交（§4.1）', () => {
  it('子 Run 不能扩大父 Run 的工具集', () => {
    const parent = baseMandate({ allowedTools: ['read_file'] })
    const child = intersectMandate(parent, { allowedTools: ['read_file', 'run_command'] })
    expect(child.allowedTools).toEqual(['read_file'])
  })

  it('deniedTools 取并集，优先级高于允许列表', () => {
    const merged = intersectMandate(
      baseMandate({ deniedTools: ['write_file'] }),
      baseMandate({ deniedTools: ['run_command'] })
    )
    expect(merged.deniedTools.sort()).toEqual(['run_command', 'write_file'])
    const r = authorizeToolCall({ toolName: 'write_file', args: {}, mandate: merged })
    expect(r.allowed).toBe(false)
    expect(r.reason).toBe('tool_denied')
  })

  it('权限模式取更严格的一方', () => {
    const merged = intersectMandate(
      baseMandate({ permissionMode: 'full' }),
      baseMandate({ permissionMode: 'plan' })
    )
    expect(merged.permissionMode).toBe('plan')
  })

  it('confirm 父 ∩ full 子 = confirm：子任务无法借求交减少确认', () => {
    const merged = intersectMandate(
      baseMandate({ permissionMode: 'confirm' }),
      baseMandate({ permissionMode: 'full' })
    )
    expect(merged.permissionMode).toBe('confirm')
  })

  it('full 父 ∩ confirm 子 = confirm：子主动收敛到逐次确认', () => {
    const merged = intersectMandate(
      baseMandate({ permissionMode: 'full' }),
      baseMandate({ permissionMode: 'confirm' })
    )
    expect(merged.permissionMode).toBe('confirm')
  })

  it('目录：子必须是父的子集', () => {
    const merged = intersectMandate(
      baseMandate({ authorizedDirs: { read: ['C:\\proj'], write: [] } }),
      baseMandate({ authorizedDirs: { read: ['C:\\proj', 'C:\\other'], write: [] } })
    )
    expect(merged.authorizedDirs.read).toEqual(['C:\\proj'])
  })

  it('预算取更小值', () => {
    const merged = intersectMandate(
      baseMandate({ limits: { maxSteps: 10, maxTokens: null } }),
      baseMandate({ limits: { maxSteps: 5, maxTokens: null } })
    )
    expect(merged.limits.maxSteps).toBe(5)
  })

  it('无 mandate 的子任务得到受限默认，不含高风险工具', () => {
    const m = defaultSubMandate(baseMandate({ permissionMode: 'full' }))
    expect(m.allowedTools).not.toContain('run_command')
    expect(m.allowedTools).not.toContain('write_file')
    expect(m.deniedTools).toContain('run_command')
    expect(m.canDelegate).toBe(false)
  })
})

describe('工具授权校验（§4.4）', () => {
  it('允许列表外的工具被拒绝', () => {
    const r = authorizeToolCall({
      toolName: 'run_command',
      args: {},
      mandate: baseMandate()
    })
    expect(r.allowed).toBe(false)
  })

  it('允许列表内的只读工具放行', () => {
    const r = authorizeToolCall({
      toolName: 'read_file',
      args: { path: 'C:\\proj\\a.txt' },
      mandate: baseMandate()
    })
    expect(r.allowed).toBe(true)
  })

  it('高风险工具未显式授权时拒绝', () => {
    const m = baseMandate({ allowedTools: ['read_file'] })
    const r = authorizeToolCall({ toolName: 'run_command', args: { command: 'dir' }, mandate: m })
    expect(r.allowed).toBe(false)
    expect(r.reason).toBe('tool_not_allowed')
  })

  it('继承父权限的空允许列表表示不额外限制工具，仍由应用审批兜底', () => {
    const m = baseMandate({ allowedTools: null })
    const r = authorizeToolCall({ toolName: 'run_command', args: { command: 'dir' }, mandate: m })
    expect(r.allowed).toBe(true)
  })

  it('计划与确认模式在授权层放行，由执行层逐次请求确认', () => {
    for (const permissionMode of ['plan', 'confirm']) {
      const m = baseMandate({ permissionMode })
      const result = authorizeToolCall({
        toolName: 'write_file',
        args: { path: 'C:\\proj\\a.txt', content: 'x' },
        mandate: m
      })
      expect(result.allowed).toBe(true)
    }
  })
})

describe('四级权限确认策略', () => {
  it('计划与变更前确认模式拦截所有副作用操作', () => {
    for (const permission of ['plan', 'confirm']) {
      expect(
        requiresToolConfirmation({ permission, toolName: 'write_file', riskLevel: 'side_effect' })
      ).toBe(true)
      expect(
        requiresToolConfirmation({ permission, toolName: 'read_file', riskLevel: 'readonly' })
      ).toBe(false)
    }
  })

  it('自主模式直接执行常规写入，但确认命令与破坏性操作', () => {
    expect(
      requiresToolConfirmation({
        permission: 'autonomous',
        toolName: 'write_file',
        riskLevel: 'side_effect'
      })
    ).toBe(false)
    expect(
      requiresToolConfirmation({
        permission: 'autonomous',
        toolName: 'run_command',
        riskLevel: 'side_effect'
      })
    ).toBe(true)
    expect(
      requiresToolConfirmation({
        permission: 'autonomous',
        toolName: 'write_file',
        riskLevel: 'destructive'
      })
    ).toBe(true)
  })

  it('完全访问仅确认破坏性操作与集群计划', () => {
    expect(
      requiresToolConfirmation({
        permission: 'full',
        toolName: 'run_command',
        riskLevel: 'side_effect'
      })
    ).toBe(false)
    expect(
      requiresToolConfirmation({
        permission: 'full',
        toolName: 'run_command',
        riskLevel: 'destructive'
      })
    ).toBe(true)
    expect(
      requiresToolConfirmation({
        permission: 'full',
        toolName: 'run_plan_confirm',
        riskLevel: 'side_effect'
      })
    ).toBe(true)
  })
})

describe('路径校验（§4.4 第 3 点）', () => {
  it('允许目录内路径通过', () => {
    expect(pathAllowed(['C:\\proj'], 'C:\\proj\\a.txt')).toBe(true)
  })

  it('路径穿越被拒绝', () => {
    expect(pathAllowed(['C:\\proj'], 'C:\\proj\\..\\secret.txt')).toBe(false)
  })

  it('相似前缀目录不被误判为内部', () => {
    expect(pathAllowed(['C:\\proj'], 'C:\\proj-evil\\a.txt')).toBe(false)
  })

  it('大小写差异不影响判定（Windows）', () => {
    expect(pathAllowed(['C:\\PROJ'], 'c:\\proj\\a.txt')).toBe(true)
  })

  it('UNC 路径不落入普通盘符目录', () => {
    expect(pathAllowed(['C:\\proj'], '\\\\server\\share\\a.txt')).toBe(false)
  })

  it('目录联接指向授权范围外时拒绝现有路径和将创建路径', () => {
    const root = tempDir()
    const allowed = path.join(root, 'allowed')
    const outside = path.join(root, 'outside')
    const link = path.join(allowed, 'escape')
    fs.mkdirSync(allowed)
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')

    expect(pathAllowed([allowed], path.join(link, 'secret.txt'))).toBe(false)
    expect(pathAllowed([allowed], path.join(link, 'new.txt'))).toBe(false)
  })

  it('授权根本身是目录联接时按真实目录授权', () => {
    const root = tempDir()
    const real = path.join(root, 'real')
    const link = path.join(root, 'alias')
    fs.mkdirSync(real)
    fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')

    expect(pathAllowed([link], path.join(link, 'new.txt'))).toBe(true)
    expect(pathAllowed([link], path.join(real, 'new.txt'))).toBe(true)
  })

  it('不存在的授权目录仍允许其内部新路径', () => {
    const root = tempDir()
    const allowed = path.join(root, 'future')
    expect(pathAllowed([allowed], path.join(allowed, 'nested', 'new.txt'))).toBe(true)
    expect(pathAllowed([allowed], path.join(allowed, 'new.txt'), { mustExist: true })).toBe(false)
  })

  it('写操作使用 write 目录，读目录不可写', () => {
    const m = baseMandate({ authorizedDirs: { read: ['C:\\proj'], write: [] } })
    const r = authorizeToolCall({
      toolName: 'write_file',
      args: { path: 'C:\\proj\\a.txt', content: 'x' },
      mandate: m
    })
    expect(r.allowed).toBe(false)
    expect(r.reason).toBe('write_path_not_allowed')
  })
})
