// 命令沙箱 · 阶段 1：安装脚本文本与提权参数的纯函数用例（引入方案 §3.4）。
// 提权安装本身（建账号/防火墙/ACL）不做自动化——属真机验证（引入方案 §五）。
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { SETUP_SCRIPT } = require('../../electron/main/agent/sandbox/setup-script')
const { buildElevatedArguments, readJsonStripBom } = require('../../electron/main/agent/sandbox/setup')

describe('SETUP_SCRIPT（提权安装脚本）', () => {
  it('覆盖账号/组/防火墙/csc/DPAPI/交换目录全部安装步骤', () => {
    expect(SETUP_SCRIPT).toContain('New-LocalUser')
    expect(SETUP_SCRIPT).toContain('New-LocalGroup')
    expect(SETUP_SCRIPT).toContain('Add-LocalGroupMember')
    expect(SETUP_SCRIPT).toContain('New-NetFirewallRule')
    expect(SETUP_SCRIPT).toContain('-LocalUser $sddl')
    expect(SETUP_SCRIPT).toContain('Direction Outbound')
    expect(SETUP_SCRIPT).toContain('Direction Inbound')
    expect(SETUP_SCRIPT).toContain("v4.0.30319\\csc.exe")
    expect(SETUP_SCRIPT).toContain('System.Security')
    expect(SETUP_SCRIPT).toContain('DataProtectionScope]::CurrentUser')
    expect(SETUP_SCRIPT).toContain('*S-1-5-18:(OI)(CI)F')
    expect(SETUP_SCRIPT).toContain('*S-1-5-32-544:(OI)(CI)F')
    expect(SETUP_SCRIPT).toContain('MiniAgentSandbox')
    expect(SETUP_SCRIPT).toContain('setup-result.json')
  })

  it('幂等语义齐全：账号沿用/重置/重建三分支', () => {
    expect(SETUP_SCRIPT).toContain('keep-account')
    expect(SETUP_SCRIPT).toContain('reset-account')
    expect(SETUP_SCRIPT).toContain('create-account')
  })

  it('PS 文本未被 JS 模板插值污染（不应残留 ${）', () => {
    expect(/\$\{/.test(SETUP_SCRIPT)).toBe(false)
  })
})

describe('buildElevatedArguments（提权内层命令行）', () => {
  it('每个参数独立加引号，路径含空格不破', () => {
    const line = buildElevatedArguments({
      ps1: 'C:\\Users\\my user\\AppData\\sandbox\\setup.ps1',
      dataDir: 'C:\\Users\\my user\\AppData\\sandbox',
      appUser: 'my user',
      helperSource: 'D:\\github\\Mini-Agent\\electron\\main\\agent\\sandbox\\helper.cs',
      helperOut: 'C:\\Users\\my user\\AppData\\sandbox\\sandbox-helper.exe'
    })
    const parts = line.split('" "').map((p) => p.replace(/^"|"$/g, ''))
    expect(parts[0]).toBe('-NoProfile')
    expect(parts).toContain('MiniAgentSandbox')
    expect(parts.some((p) => p.includes('my user'))).toBe(true)
    // 引号内不应残留未闭合的裸空格
    expect(parts.every((p) => !/\s/.test(p) || p.includes(' ') === p.includes('my user') || p.startsWith('-'))).toBe(true)
  })
})

describe('readJsonStripBom（结果文件解析）', () => {
  let dir
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(tmpdir(), 'miniagent-sandbox-setup-'))
  })
  it('跳过 PS5 写入的 UTF-8 BOM', () => {
    const file = path.join(dir, 'setup-result.json')
    fs.writeFileSync(file, '\uFEFF{"ok":false,"error":"boom"}', 'utf8')
    expect(readJsonStripBom(file)).toEqual({ ok: false, error: 'boom' })
  })
  it('文件缺失或非法 JSON 返回 null，不抛错', () => {
    expect(readJsonStripBom(path.join(dir, 'missing.json'))).toBeNull()
    const file = path.join(dir, 'bad.json')
    fs.writeFileSync(file, 'not-json', 'utf8')
    expect(readJsonStripBom(file)).toBeNull()
  })
})
