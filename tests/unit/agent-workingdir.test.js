import { beforeEach, describe, expect, it } from 'vitest'
import os from 'os'
import dbm from '../../electron/store/db'
import repos from '../../electron/store/repos'
import { resolveAuthorizedDirs, resolveWorkingDir } from '../../electron/main/agent'

beforeEach(() => {
  dbm.close()
  dbm.open(':memory:')
})

// 任务模式命令执行目录：会话所属项目 → 公共默认目录 → 用户主目录
describe('agent workingDir resolution', () => {
  it('uses the conversation project path first', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    expect(resolveWorkingDir(db, cid, { agentWorkingDir: 'C:\\default' })).toBe('C:\\proj')
  })

  it('falls back to the public default directory then homedir', () => {
    const db = dbm.get()
    const cid = repos.createConversation(db, {}).id
    expect(resolveWorkingDir(db, cid, { agentWorkingDir: 'C:\\default' })).toBe('C:\\default')
    expect(resolveWorkingDir(db, cid, {})).toBe(os.homedir())
    expect(resolveWorkingDir(db, null, {})).toBe(os.homedir())
  })

  it('falls back when the project is gone or conversation missing', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    repos.softDeleteProject(db, p.id)
    expect(resolveWorkingDir(db, cid, { agentWorkingDir: 'C:\\default' })).toBe('C:\\default')
    expect(resolveWorkingDir(db, cid, {})).toBe(os.homedir())
    expect(resolveWorkingDir(db, '不存在', {})).toBe(os.homedir())
  })
})

describe('agent authorized directory resolution', () => {
  it('authorizes only the project directory for project conversations', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    expect(
      resolveAuthorizedDirs(db, cid, {
        agentWorkingDir: 'C:\\default',
        agentAuthorizedDirs: ['C:\\legacy']
      })
    ).toEqual(['C:\\proj'])
  })

  it('uses the public default directory for standalone conversations', () => {
    const db = dbm.get()
    const cid = repos.createConversation(db, {}).id
    expect(
      resolveAuthorizedDirs(db, cid, {
        agentWorkingDir: 'C:\\default',
        agentAuthorizedDirs: ['C:\\legacy']
      })
    ).toEqual(['C:\\default'])
  })

  it('does not authorize homedir or legacy directories when no default is configured', () => {
    const db = dbm.get()
    const cid = repos.createConversation(db, {}).id
    expect(resolveAuthorizedDirs(db, cid, { agentAuthorizedDirs: ['C:\\legacy'] })).toEqual([])
    expect(resolveAuthorizedDirs(db, null, {})).toEqual([])
  })

  it('falls back to the public default when the project is deleted', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    repos.softDeleteProject(db, p.id)
    expect(resolveAuthorizedDirs(db, cid, { agentWorkingDir: 'C:\\default' })).toEqual([
      'C:\\default'
    ])
  })

  it('adds an isolated worktree to the inherited root', () => {
    const db = dbm.get()
    const p = repos.createProject(db, { name: 'P', path: 'C:\\proj' })
    const cid = repos.createConversation(db, { projectId: p.id }).id
    expect(resolveAuthorizedDirs(db, cid, {}, 'C:\\worktree')).toEqual(['C:\\proj', 'C:\\worktree'])
    const standalone = repos.createConversation(db, {}).id
    expect(
      resolveAuthorizedDirs(db, standalone, { agentWorkingDir: 'C:\\default' }, 'C:\\worktree')
    ).toEqual(['C:\\default', 'C:\\worktree'])
  })
})
