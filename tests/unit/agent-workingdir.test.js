import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dbm from '../../electron/store/db'
import repos from '../../electron/store/repos'
import { resolveAuthorizedDirs, resolveWorkingDir } from '../../electron/main/agent'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')

let originalElectron
let appRoot

beforeEach(() => {
  originalElectron = require.cache[electronPath].exports
  appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-wdir-app-'))
  require.cache[electronPath].exports = {
    app: { getPath: () => os.tmpdir(), getAppPath: () => appRoot }
  }
  dbm.close()
  dbm.open(':memory:')
})

afterEach(() => {
  dbm.close()
  require.cache[electronPath].exports = originalElectron
  try {
    fs.rmSync(appRoot, { recursive: true, force: true })
  } catch {
    // Windows 文件占用偶发，留给系统清理
  }
})

// 授权目录两类：项目会话 → 项目目录；独立会话 → 内置公共目录（安装目录内 workspace，应用代建）。
describe('agent workingDir resolution', () => {
  it('uses the conversation project path first', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    expect(resolveWorkingDir(db, cid)).toBe('C:\\proj')
  })

  it('falls back to the builtin workspace for standalone conversations', () => {
    const db = dbm.get()
    const cid = repos.createConversation(db, {}).id
    expect(resolveWorkingDir(db, cid)).toBe(path.join(appRoot, 'workspace'))
    expect(resolveWorkingDir(db, null)).toBe(path.join(appRoot, 'workspace'))
  })

  it('falls back to the builtin workspace when the project is gone', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    repos.softDeleteProject(db, p.id)
    expect(resolveWorkingDir(db, cid)).toBe(path.join(appRoot, 'workspace'))
    expect(resolveWorkingDir(db, '不存在')).toBe(path.join(appRoot, 'workspace'))
  })
})

describe('agent authorized directory resolution', () => {
  it('authorizes only the project directory for project conversations', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    expect(resolveAuthorizedDirs(db, cid)).toEqual(['C:\\proj'])
  })

  it('authorizes the builtin workspace for standalone conversations', () => {
    const db = dbm.get()
    const cid = repos.createConversation(db, {}).id
    expect(resolveAuthorizedDirs(db, cid)).toEqual([path.join(appRoot, 'workspace')])
  })

  it('falls back to the builtin workspace when the project is deleted', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    repos.softDeleteProject(db, p.id)
    expect(resolveAuthorizedDirs(db, cid)).toEqual([path.join(appRoot, 'workspace')])
  })

  it('adds an isolated worktree to the inherited root', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    expect(resolveAuthorizedDirs(db, cid, 'C:\\worktree')).toEqual(['C:\\proj', 'C:\\worktree'])
    const standalone = repos.createConversation(db, {}).id
    expect(resolveAuthorizedDirs(db, standalone, 'C:\\worktree')).toEqual([
      path.join(appRoot, 'workspace'),
      'C:\\worktree'
    ])
  })
})
