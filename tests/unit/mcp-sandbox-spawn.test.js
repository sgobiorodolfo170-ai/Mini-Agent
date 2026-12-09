// E4：MCP 服务器沙箱启动参数（helper --stdio）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')

let originalElectron
let root
let spawnModule

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-mcp-sandbox-'))
  originalElectron = require.cache[electronPath].exports
  require.cache[electronPath].exports = {
    app: { getPath: () => root, getAppPath: () => root, isPackaged: false }
  }
  delete require.cache[require.resolve('../../electron/main/agent/sandbox/mcp-spawn')]
  spawnModule = require('../../electron/main/agent/sandbox/mcp-spawn')
})

afterEach(() => {
  require.cache[electronPath].exports = originalElectron
  fs.rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('sandbox MCP command guard', () => {
  it('拒绝 .cmd/.bat 与 shell 元字符', () => {
    expect(spawnModule.assertSandboxMcpCommand('npx.cmd').ok).toBe(false)
    expect(spawnModule.assertSandboxMcpCommand('server.bat').ok).toBe(false)
    expect(spawnModule.assertSandboxMcpCommand('node & calc.exe').ok).toBe(false)
    expect(spawnModule.assertSandboxMcpCommand('C:\\Program Files\\nodejs\\node.exe').ok).toBe(true)
    expect(spawnModule.assertSandboxMcpCommand('node').ok).toBe(true)
  })
})

describe('createSandboxMcpSpawn', () => {
  it('把命令/参数 base64 后交给 helper --stdio，并注入联网代理', () => {
    const sandboxDir = path.join(root, 'sandbox')
    fs.mkdirSync(sandboxDir, { recursive: true })
    fs.writeFileSync(path.join(sandboxDir, 'sandbox-helper.exe'), 'stub')
    const calls = []
    const spawnImpl = (file, args, opts) => {
      calls.push({ file, args, opts })
      return { stdin: {}, stdout: {}, stderr: {}, on: () => {} }
    }
    const spawn = spawnModule.createSandboxMcpSpawn({
      account: 'net',
      cwd: 'D:\\work\\demo',
      proxyUrl: 'http://127.0.0.1:17890',
      spawnImpl
    })
    spawn('C:\\nodejs\\node.exe', ['server.js', '--flag', 'a b"c'])
    expect(calls).toHaveLength(1)
    const { file, args, opts } = calls[0]
    expect(file).toBe(path.join(sandboxDir, 'sandbox-helper.exe'))
    expect(args[0]).toBe('--stdio')
    expect(args).toContain('--account')
    expect(args[args.indexOf('--account') + 1]).toBe('MiniAgentSandboxNet')
    expect(args[args.indexOf('--pwfile') + 1]).toBe(path.join(sandboxDir, 'net.password'))
    expect(args[args.indexOf('--exe-b64') + 1]).toBe(
      Buffer.from('C:\\nodejs\\node.exe', 'utf8').toString('base64')
    )
    const decodedArgs = []
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '--arg-b64')
        decodedArgs.push(Buffer.from(args[i + 1], 'base64').toString('utf8'))
    }
    expect(decodedArgs).toEqual(['server.js', '--flag', 'a b"c'])
    expect(args).toContain('HTTPS_PROXY=http://127.0.0.1:17890')
    expect(opts.stdio).toEqual(['pipe', 'pipe', 'pipe'])
  })

  it('helper 未安装时明确拒绝，不悄悄回退当前用户启动', () => {
    const spawn = spawnModule.createSandboxMcpSpawn({
      account: 'net',
      cwd: root,
      proxyUrl: 'http://127.0.0.1:17890',
      spawnImpl: () => {
        throw new Error('不该走到 spawn')
      }
    })
    expect(() => spawn('node', ['server.js'])).toThrow(/helper 未安装/)
  })
})
