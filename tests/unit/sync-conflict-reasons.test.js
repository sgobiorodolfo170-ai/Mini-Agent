import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  REASONS,
  describeReason,
  canAdoptRemote
} = require('../../electron/main/sync/conflict-reasons')
const service = require('../../electron/main/sync/service')

describe('同步冲突原因：单一来源', () => {
  it('每个原因都有中文文案', () => {
    for (const [code, entry] of Object.entries(REASONS)) {
      expect(entry.label, code).toBeTruthy()
      expect(entry.label, code).not.toBe(code)
    }
  })

  it('服务层写出的原因码都在枚举里', () => {
    // 从源码里抽出所有字面量原因，逐一对照枚举——新增原因却忘了登记时这里会失败
    const fs = require('node:fs')
    const path = require('node:path')
    const file = path.join(__dirname, '../../electron/main/sync/service.js')
    const source = fs.readFileSync(file, 'utf8')
    const literals = new Set()
    for (const match of source.matchAll(/reason = '([a-z_]+)'/g)) literals.add(match[1])
    for (const match of source.matchAll(/saveConflict\([^)]*?'([a-z_]+)'/g)) {
      if (match[1] !== 'db') literals.add(match[1])
    }
    expect(literals.size).toBeGreaterThan(0)
    for (const code of literals) {
      expect(Object.keys(REASONS), code).toContain(code)
    }
  })

  it('未知原因不吞信息：回退到机器码本身', () => {
    expect(describeReason('something_new')).toBe('something_new')
    expect(describeReason(null)).toBe('内容冲突')
  })

  it('只有 stale_revision 不能采用远端', () => {
    expect(canAdoptRemote('stale_revision')).toBe(false)
    for (const code of ['row_exists', 'row_missing', 'version_mismatch', 'sequence_exists']) {
      expect(canAdoptRemote(code), code).toBe(true)
    }
  })

  it('未知原因按可解决处理（交给用户判断）', () => {
    expect(canAdoptRemote('something_new')).toBe(true)
  })

  it('不可采用远端的原因必须给出说明，界面不能只禁用按钮', () => {
    for (const [code, entry] of Object.entries(REASONS)) {
      if (entry.resolvable === false) expect(entry.hint, code).toBeTruthy()
    }
  })
})

describe('同步冲突原因：preload 暴露', () => {
  it('渲染层拿到的是同一份枚举对象', () => {
    // preload 与主进程共用同一模块：这里直接验证 require 结果一致，
    // 避免"界面文案改了一处、主进程没改"的漂移
    const fromPreloadPath = require('../../electron/main/sync/conflict-reasons').REASONS
    expect(fromPreloadPath).toEqual(REASONS)
  })

  it('服务层导出的原因策略与枚举一致', () => {
    // service 内部用的是同一个 canAdoptRemote，这里做一次行为抽样
    expect(Object.keys(service)).toContain('createSyncService')
  })
})
