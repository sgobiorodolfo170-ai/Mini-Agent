import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  instructionDirs,
  loadProjectInstructions
} from '../../electron/main/agent/project-instructions'

let root

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-agents-md-'))
  fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('instructionDirs', () => {
  it('walks from root to cwd without going above root', () => {
    const dirs = instructionDirs(root, path.join(root, 'sub', 'deep'))
    expect(dirs).toEqual([root, path.join(root, 'sub'), path.join(root, 'sub', 'deep')])
  })

  it('keeps only root and the worktree root when cwd is outside', () => {
    const outside = path.join(os.tmpdir(), `miniagent-worktree-${process.pid}-${Date.now()}`)
    fs.mkdirSync(outside)
    try {
      expect(instructionDirs(root, outside)).toEqual([root, outside])
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('loadProjectInstructions', () => {
  it('concatenates root to cwd and lets override replace AGENTS.md in the same directory', () => {
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'ROOT RULES')
    fs.writeFileSync(path.join(root, 'sub', 'AGENTS.md'), 'SUB RULES')
    fs.writeFileSync(path.join(root, 'sub', 'AGENTS.override.md'), 'SUB OVERRIDE')
    fs.writeFileSync(path.join(root, 'sub', 'deep', 'AGENTS.md'), 'DEEP RULES')

    const { text, files } = loadProjectInstructions({
      root,
      cwd: path.join(root, 'sub', 'deep'),
      authorizedDirs: [root]
    })
    expect(text).toContain('ROOT RULES')
    expect(text).toContain('SUB OVERRIDE')
    expect(text).not.toContain('SUB RULES')
    expect(text).toContain('DEEP RULES')
    expect(files).toHaveLength(3)
    expect(text.indexOf('ROOT RULES')).toBeLessThan(text.indexOf('SUB OVERRIDE'))
    expect(text.indexOf('SUB OVERRIDE')).toBeLessThan(text.indexOf('DEEP RULES'))
  })

  it('returns empty text when no instruction file exists', () => {
    const { text, files } = loadProjectInstructions({
      root,
      cwd: path.join(root, 'sub'),
      authorizedDirs: [root]
    })
    expect(text).toBe('')
    expect(files).toEqual([])
  })

  it('caps the total content at the byte budget', () => {
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'A'.repeat(500))
    const { text } = loadProjectInstructions({
      root,
      cwd: root,
      authorizedDirs: [root],
      maxBytes: 300
    })
    expect(text).toContain('项目指令超过 300 字节预算')
    expect(text.length).toBeLessThan(600)
  })

  it('skips files outside the authorized directories', () => {
    const outside = path.join(os.tmpdir(), `miniagent-agents-outside-${process.pid}-${Date.now()}`)
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'AGENTS.md'), 'OUTSIDE SECRET')
    try {
      const { text } = loadProjectInstructions({
        root,
        cwd: outside,
        authorizedDirs: [root]
      })
      expect(text).not.toContain('OUTSIDE SECRET')
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})
