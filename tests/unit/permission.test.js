import { describe, expect, it } from 'vitest'
import {
  PERMISSION_MODES,
  LEGACY_PERMISSION_MODES,
  normalizePermission,
  stricterPermission,
  decideToolPermission
} from '../../electron/main/agent/permission'

describe('normalizePermission（归一化）', () => {
  it('四级原样返回', () => {
    for (const mode of PERMISSION_MODES) expect(normalizePermission(mode)).toBe(mode)
  })

  it('旧值按映射收敛：default → confirm、readonly → plan', () => {
    expect(LEGACY_PERMISSION_MODES).toEqual({ default: 'confirm', readonly: 'plan' })
    expect(normalizePermission('default')).toBe('confirm')
    expect(normalizePermission('readonly')).toBe('plan')
  })

  it('非法值、空值与原型键一律回退，不放大', () => {
    expect(normalizePermission('godmode')).toBe('confirm')
    expect(normalizePermission('')).toBe('confirm')
    expect(normalizePermission(undefined)).toBe('confirm')
    expect(normalizePermission(null)).toBe('confirm')
    expect(normalizePermission(123)).toBe('confirm')
    // obj[value] 直查会命中原型属性；这里必须回退
    expect(normalizePermission('constructor')).toBe('confirm')
    expect(normalizePermission('toString')).toBe('confirm')
    expect(normalizePermission('hasOwnProperty')).toBe('confirm')
  })

  it('支持自定义回退值', () => {
    expect(normalizePermission('bad', 'plan')).toBe('plan')
    expect(normalizePermission(undefined, 'autonomous')).toBe('autonomous')
  })
})

describe('stricterPermission（求交/钳制）', () => {
  it('取更严格的一方，rank 越小越严格', () => {
    expect(stricterPermission('full', 'plan')).toBe('plan')
    expect(stricterPermission('plan', 'full')).toBe('plan')
    expect(stricterPermission('confirm', 'autonomous')).toBe('confirm')
    expect(stricterPermission('autonomous', 'confirm')).toBe('confirm')
    expect(stricterPermission('full', 'autonomous')).toBe('autonomous')
    expect(stricterPermission('autonomous', 'autonomous')).toBe('autonomous')
  })

  it('非法输入先归一化（默认 confirm），不会放大', () => {
    expect(stricterPermission('full', 'godmode')).toBe('confirm')
    expect(stricterPermission(undefined, null)).toBe('confirm')
  })
})

describe('decideToolPermission（四级裁定矩阵）', () => {
  const matrix = (permission) => ({
    readonly: decideToolPermission({ permission, toolName: 'read_file', riskLevel: 'readonly' }),
    routine: decideToolPermission({ permission, toolName: 'write_file', riskLevel: 'routine' }),
    side_effect: decideToolPermission({
      permission,
      toolName: 'run_command',
      riskLevel: 'side_effect'
    }),
    destructive: decideToolPermission({
      permission,
      toolName: 'run_command',
      riskLevel: 'destructive'
    }),
    plan_confirm: decideToolPermission({
      permission,
      toolName: 'run_plan_confirm',
      riskLevel: 'side_effect'
    })
  })

  it('计划模式：只读直接执行，其余一律拒绝', () => {
    expect(matrix('plan')).toEqual({
      readonly: 'auto',
      routine: 'deny',
      side_effect: 'deny',
      destructive: 'deny',
      plan_confirm: 'deny'
    })
  })

  it('变更前确认：只读直接执行，其余逐次确认', () => {
    expect(matrix('confirm')).toEqual({
      readonly: 'auto',
      routine: 'confirm',
      side_effect: 'confirm',
      destructive: 'confirm',
      plan_confirm: 'confirm'
    })
  })

  it('自主模式：常规操作放行，有风险副作用与破坏性确认', () => {
    expect(matrix('autonomous')).toEqual({
      readonly: 'auto',
      routine: 'auto',
      side_effect: 'confirm',
      destructive: 'confirm',
      plan_confirm: 'confirm'
    })
  })

  it('完全访问：仅破坏性命令与集群计划确认', () => {
    expect(matrix('full')).toEqual({
      readonly: 'auto',
      routine: 'auto',
      side_effect: 'auto',
      destructive: 'confirm',
      plan_confirm: 'confirm'
    })
  })

  it('未知风险按有风险的副作用处理，未知模式按变更前确认处理', () => {
    // 自主模式下 side_effect 需确认，未知风险同样需确认
    expect(
      decideToolPermission({ permission: 'autonomous', toolName: 'new_tool', riskLevel: 'weird' })
    ).toBe('confirm')
    expect(
      decideToolPermission({ permission: 'autonomous', toolName: 'new_tool', riskLevel: undefined })
    ).toBe('confirm')
    // readonly 不受未知模式影响：只读永远直接执行；其余风险在未知模式下按 confirm
    expect(
      decideToolPermission({ permission: 'godmode', toolName: 'read_file', riskLevel: 'readonly' })
    ).toBe('auto')
    expect(
      decideToolPermission({ permission: 'godmode', toolName: 'write_file', riskLevel: 'routine' })
    ).toBe('confirm')
  })
})
