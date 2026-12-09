// 命令沙箱 · 阶段 1：执行器纯函数与 fail closed 用例（引入方案 §3.5）。
// 沙箱真实执行（CreateProcessWithLogonW/防火墙/ACL）不做自动化——属真机验证（引入方案 §五）。
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')
let originalElectron
const cp = require('node:child_process')
// 独立的 userData：避免与其他测试文件共用 tmpdir()/sandbox 下的 helper/password/setup-result。
const TEST_USER_DATA = fs.mkdtempSync(path.join(tmpdir(), 'miniagent-sandbox-executor-'))

beforeEach(() => {
  originalElectron = require.cache[electronPath].exports
  require.cache[electronPath].exports = {
    app: { getPath: () => TEST_USER_DATA, getAppPath: () => TEST_USER_DATA, isPackaged: false }
  }
})

afterEach(() => {
  require.cache[electronPath].exports = originalElectron
  vi.restoreAllMocks()
})

const {
  parseHelperLine,
  run,
  isReady,
  isUsable,
  markDegraded,
  resetUsability,
  ensureDirAcl,
  resetDirCache
} = require('../../electron/main/agent/sandbox/executor')
const sandboxPaths = require('../../electron/main/agent/sandbox/paths')

describe('parseHelperLine（helper stdout 协议）', () => {
  it('OK 行：退出码/超时位/输出 base64', () => {
    const b64 = Buffer.from('hello 沙箱', 'utf8').toString('base64')
    expect(parseHelperLine(`OK 0 0 ${b64}`)).toEqual({
      ok: true,
      exitCode: 0,
      timedOut: false,
      output: 'hello 沙箱'
    })
    expect(parseHelperLine(`OK 5 1 ${b64}`)).toMatchObject({
      ok: true,
      exitCode: 5,
      timedOut: true
    })
    expect(parseHelperLine(`OK 5 1 `)).toMatchObject({
      ok: true,
      exitCode: 5,
      timedOut: true,
      output: ''
    })
  })
  it('取最后一行非空输出（容忍杂散行）', () => {
    expect(parseHelperLine('loading...\r\nOK 0 0 dGVzdA==')).toMatchObject({ exitCode: 0 })
  })
  it('ERR 行与无输出行返回失败', () => {
    expect(parseHelperLine('ERR Logon failure')).toEqual({ ok: false, error: 'Logon failure' })
    expect(parseHelperLine('')).toEqual({ ok: false, error: 'helper 无有效输出' })
    expect(parseHelperLine(null)).toEqual({ ok: false, error: 'helper 无有效输出' })
  })
})

describe('fail closed（沙箱不可用绝不回退普通执行）', () => {
  it('未安装：run 返回失败安全结果，不执行任何命令', async () => {
    resetDirCache()
    expect(isReady()).toBe(false)
    const r = await run({ command: 'Write-Output ok', cwd: tmpdir(), timeoutMs: 5000 })
    expect(r).toMatchObject({ ok: false, sandboxed: false, failClosed: true })
    expect(r.output).toContain('命令沙箱')
    expect(r.output).toContain('未执行')
  })
})

describe('ensureDirAcl（授权目录运行时 ACL）', () => {
  let dir
  beforeEach(() => {
    resetDirCache()
    dir = fs.mkdtempSync(path.join(tmpdir(), 'miniagent-sandbox-acl-'))
  })
  afterEach(() => {
    resetDirCache()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('授予沙箱账号 Modify；含 .git 的目录对双账号递归 deny 写删', () => {
    const gitDir = path.join(dir, '.git')
    fs.mkdirSync(gitDir)
    const spy = vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    expect(ensureDirAcl(dir)).toBe(true)
    const calls = spy.mock.calls.map((c) => c[1])
    expect(calls[0]).toEqual([dir, '/grant', 'MiniAgentSandbox:(OI)(CI)M'])
    // 阶段 3：联网账号同步授权（best-effort）
    expect(calls[1]).toEqual([dir, '/grant', 'MiniAgentSandboxNet:(OI)(CI)M'])
    expect(calls[2]).toEqual([gitDir, '/deny', 'MiniAgentSandbox:(OI)(CI)(WD,AD,WEA,WA,DC,DE)'])
    expect(calls[3]).toEqual([gitDir, '/deny', 'MiniAgentSandboxNet:(OI)(CI)(WD,AD,WEA,WA,DC,DE)'])
    // 幂等：已授权目录不再重复调用 icacls
    expect(ensureDirAcl(dir)).toBe(true)
    expect(spy).toHaveBeenCalledTimes(4)
  })

  it('目录删除重建后缓存过期，重新执行 icacls（按创建时间检测）', () => {
    const spy = vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    expect(ensureDirAcl(dir)).toBe(true)
    const firstRunCalls = spy.mock.calls.length
    // 同一路径删除重建：创建时间变化 → 缓存过期 → 重新授权（否则新目录拿不到 grant/deny）
    const real = fs.statSync(dir)
    const statSpy = vi
      .spyOn(fs, 'statSync')
      .mockReturnValue({ ...real, birthtimeMs: real.birthtimeMs + 1 })
    expect(ensureDirAcl(dir)).toBe(true)
    expect(spy.mock.calls.length).toBeGreaterThan(firstRunCalls)
    // 新创建时间已入缓存：再次调用不再重复 icacls（双账号授权每次 +2）
    expect(ensureDirAcl(dir)).toBe(true)
    expect(spy.mock.calls.length).toBe(firstRunCalls + 2)
    statSpy.mockRestore()
  })

  it('.git 为 worktree 指针文件时双账号按文件 deny', () => {
    const gitFile = path.join(dir, '.git')
    fs.writeFileSync(gitFile, 'gitdir: ../.git/worktrees/x', 'utf8')
    const spy = vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    expect(ensureDirAcl(dir)).toBe(true)
    expect(spy.mock.calls[2][1]).toEqual([gitFile, '/deny', 'MiniAgentSandbox:(WD,AD,WEA,WA,DE)'])
    expect(spy.mock.calls[3][1]).toEqual([
      gitFile,
      '/deny',
      'MiniAgentSandboxNet:(WD,AD,WEA,WA,DE)'
    ])
  })

  it('icacls 失败返回 false（fail closed 方向）', () => {
    const spy = vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 5 })
    expect(ensureDirAcl(dir)).toBe(false)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('目录不存在返回 false', () => {
    expect(ensureDirAcl(path.join(dir, 'missing'))).toBe(false)
  })
})

describe('isUsable（沙箱账号可用性，阶段 2）', () => {
  let helperFile
  let pwFile
  beforeEach(() => {
    resetUsability()
    resetDirCache()
    helperFile = sandboxPaths.helperPath()
    pwFile = sandboxPaths.passwordFile()
    fs.rmSync(helperFile, { force: true })
    fs.rmSync(pwFile, { force: true })
    // E3：net 可用性额外要求防火墙已升级到回环代理规则（setup-result 带 proxyPort）
    fs.writeFileSync(sandboxPaths.setupResultFile(), JSON.stringify({ ok: true, proxyPort: 17890 }))
    try {
      fs.mkdirSync(sandboxPaths.SWAP_DIR, { recursive: true })
    } catch {
      // 非管理员环境建不了交换目录时，依赖既有目录或跳过相关断言
    }
  })
  afterEach(() => {
    resetUsability()
    fs.rmSync(helperFile, { force: true })
    fs.rmSync(pwFile, { force: true })
    fs.rmSync(sandboxPaths.setupResultFile(), { force: true })
  })

  it('文件三件套缺失 → false 且不发起账号探测（短路）', () => {
    const spy = vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    expect(isUsable()).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it('文件齐全 + 账号在线 → true，缓存有效期内不重复探测', () => {
    const spy = vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    expect(isUsable()).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(isUsable()).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('账号被删（net user 非 0）→ isUsable false，run 返回「沙箱账号不可用」失败安全', async () => {
    vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 2 })
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    expect(isUsable()).toBe(false)
    const r = await run({ command: 'Write-Output ok', cwd: tmpdir(), timeoutMs: 5000 })
    expect(r.failClosed).toBe(true)
    expect(r.output).toContain('沙箱账号不可用')
    expect(r.output).not.toContain('sandbox-ok')
  })

  it('markDegraded 后立即可用性为 false，resetUsability 恢复', () => {
    vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    expect(isUsable()).toBe(true)
    markDegraded()
    expect(isUsable()).toBe(false)
    resetUsability()
    expect(isUsable()).toBe(true)
  })

  it('阶段 3：联网账号独立探测——离线可用而联网账号缺失时，net 路由 fail closed', async () => {
    vi.spyOn(cp, 'spawnSync').mockImplementation((_exe, args) => {
      const name = Array.isArray(args) ? args[1] : ''
      return name === 'MiniAgentSandboxNet' ? { status: 2 } : { status: 0 }
    })
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    expect(isUsable()).toBe(true)
    expect(isUsable('net')).toBe(false)
    const r = await run({
      command: 'curl --version',
      cwd: tmpdir(),
      timeoutMs: 5000,
      account: 'net'
    })
    expect(r.failClosed).toBe(true)
    expect(r.output).toContain('沙箱联网账号不可用')
  })

  it('阶段 3：账号探测按账号名分别缓存，互不串扰', () => {
    vi.spyOn(cp, 'spawnSync').mockImplementation((_exe, args) => {
      const name = Array.isArray(args) ? args[1] : ''
      return name === 'MiniAgentSandboxNet' ? { status: 2 } : { status: 0 }
    })
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    expect(isUsable('net')).toBe(false)
    expect(isUsable()).toBe(true)
    // 反向重置后 net 恢复（探测结果重新拉起）
    resetUsability()
    vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    expect(isUsable('net')).toBe(true)
  })

  it('E3：联网命令把回环代理地址注入子进程环境', async () => {
    vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    const exec = vi.spyOn(cp, 'execFile').mockImplementation((_file, _args, _opts, cb) => {
      queueMicrotask(() => cb(null, 'OK 0 0 ' + Buffer.from('ok').toString('base64')))
      return { once: () => {}, on: () => {}, kill: () => {}, killed: false }
    })
    const r = await run({
      command: 'curl https://registry.npmjs.org/',
      cwd: tmpdir(),
      timeoutMs: 5000,
      account: 'net',
      proxyUrl: 'http://127.0.0.1:17890'
    })
    expect(r.ok).toBe(true)
    const args = exec.mock.calls[0][1]
    expect(args).toContain('HTTPS_PROXY=http://127.0.0.1:17890')
    expect(args).toContain('http_proxy=http://127.0.0.1:17890')
    expect(args).toContain('NO_PROXY=localhost,127.0.0.1,::1')
  })

  it('E3：防火墙未升级（setup-result 无 proxyPort）时联网命令 fail closed', async () => {
    vi.spyOn(cp, 'spawnSync').mockReturnValue({ status: 0 })
    fs.writeFileSync(helperFile, 'stub')
    fs.writeFileSync(pwFile, 'stub')
    fs.writeFileSync(sandboxPaths.setupResultFile(), JSON.stringify({ ok: true }))
    resetUsability()
    const r = await run({
      command: 'curl https://registry.npmjs.org/',
      cwd: tmpdir(),
      timeoutMs: 5000,
      account: 'net',
      proxyUrl: 'http://127.0.0.1:17890'
    })
    expect(r.failClosed).toBe(true)
    expect(r.output).toContain('防火墙规则未升级')
    expect(isUsable('net')).toBe(false)
  })
})
