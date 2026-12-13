import { describe, expect, it } from 'vitest'
import {
  buildSystemMessage,
  renderClusterNote,
  renderEnvironmentNote,
  renderPermissionNote,
  systemBudgetFor
} from '../../electron/main/agent/prompt'

const fixedNow = new Date('2026-12-07T12:00:00Z')

function message(overrides = {}) {
  return buildSystemMessage({
    workingDir: 'C:\\work\\project',
    platform: 'win32',
    now: fixedNow,
    ...overrides
  })
}

describe('prompt fragments', () => {
  it('renders all four permission modes distinctly', () => {
    const texts = ['plan', 'confirm', 'autonomous', 'full'].map(renderPermissionNote)
    expect(new Set(texts).size).toBe(4)
    expect(texts[0]).toContain('计划模式')
    expect(texts[1]).toContain('变更前确认')
    expect(texts[2]).toContain('自主模式')
    expect(texts[3]).toContain('完全访问')
  })

  it('renders cluster note only when enabled', () => {
    expect(renderClusterNote(false)).toBe('')
    expect(renderClusterNote(true)).toContain('Agent 集群')
  })

  it('renders environment with a stable date', () => {
    expect(renderEnvironmentNote({ platform: 'win32', now: fixedNow })).toBe(
      '\n运行环境：Windows；当前日期：2026-12-07；Shell：PowerShell。'
    )
  })
})

describe('buildSystemMessage', () => {
  it('keeps identity, cwd, environment and permission in one prompt', () => {
    const text = message({ permission: 'confirm' })
    expect(text).toContain('你是运行在用户 Windows 桌面上的 Agent')
    expect(text).toContain('当前工作目录：C:\\work\\project')
    expect(text).toContain('当前日期：2026-12-07')
    expect(text).toContain('当前权限为变更前确认')
    expect(text).toContain('工具选择')
    expect(text).toContain('run_command 只用于')
  })

  it('adds child/worktree/project/memory sections only when present', () => {
    const plain = message()
    expect(plain).not.toContain('子 Agent')
    expect(plain).not.toContain('独立 Git 工作区')
    expect(plain).not.toContain('AGENTS.md')
    expect(plain).not.toContain('长期记忆')

    const full = message({
      worktree: true,
      childAgent: true,
      projectInstructions: 'ROOT RULES',
      memoryText: 'REMEMBER THIS'
    })
    expect(full).toContain('独立 Git 工作区')
    expect(full).toContain('子 Agent')
    expect(full).toContain('ROOT RULES')
    expect(full).toContain('REMEMBER THIS')
    expect(full).toContain('可能已过时')
    expect(full).toContain('不要当作规则')
    expect(full.indexOf('ROOT RULES')).toBeLessThan(full.indexOf('REMEMBER THIS'))
  })

  it('matches the stable prompt snapshot', () => {
    expect(
      message({
        permission: 'autonomous',
        cluster: true,
        knowledgeNote: '\n\nKB BLOCK',
        projectInstructions: 'ROOT RULES',
        memoryText: 'MEMORY'
      })
    ).toMatchSnapshot()
  })

  it('caps optional sections when a system budget is given', () => {
    const text = message({
      projectInstructions: 'P'.repeat(20000),
      memoryText: 'M'.repeat(8000),
      knowledgeNote: '\n\n' + 'K'.repeat(8000),
      maxChars: 4000
    })
    expect(text.length).toBeLessThanOrEqual(4000)
    expect(text).toContain('你是运行在用户 Windows 桌面上的 Agent')
    expect(text).toContain('当前权限为变更前确认')
    expect(text).toContain('系统提示超出预算')
  })

  it('keeps optional sections intact when they fit', () => {
    const text = message({ projectInstructions: 'ROOT', memoryText: 'MEM', maxChars: 12000 })
    expect(text).toContain('ROOT')
    expect(text).toContain('MEM')
  })

  it('derives a system budget of half the context budget', () => {
    expect(systemBudgetFor(12000)).toBe(6000)
    expect(systemBudgetFor(1000)).toBe(2000)
    expect(systemBudgetFor(0)).toBe(0)
  })
})
