// MCP 服务器 · 沙箱 stdio 管道（E4）：让 MCP 子进程与 run_command 走同一套沙箱账号。
//
// helper（sandbox-helper.exe）新增 --stdio 模式：在沙箱账号下启动目标进程，并把
// 自己的 stdin/stdout/stderr 与子进程对接。对 MCP 客户端来说，它只是在和一个普通的
// stdio 子进程说话，协议不变；对系统来说，服务器进程落在沙箱账号 + 防火墙边界内。
//
// 沙箱 MCP 只支持可执行文件（node.exe / 绝对路径 exe），不接 .cmd/.bat——后者必须
// 经过 cmd.exe 二次解析，参数里的 & | > 会变成命令注入面，宁可拒绝。
const fs = require('node:fs')
const cp = require('node:child_process')
const { sanitizeChildEnv } = require('./env')
const { proxyEnv } = require('./proxy-env')
const {
  SANDBOX_ACCOUNT,
  NET_ACCOUNT,
  helperPath,
  netPasswordFile,
  passwordFile,
  SWAP_DIR
} = require('./paths')

const SHELL_SCRIPT = /\.(cmd|bat)$/i
const SHELL_META = /[&|<>^%]/

function assertSandboxMcpCommand(command) {
  const text = String(command == null ? '' : command).trim()
  if (!text) return { ok: false, reason: 'MCP 服务器未配置启动命令' }
  if (SHELL_SCRIPT.test(text)) {
    return {
      ok: false,
      reason: '沙箱 MCP 不支持 .cmd/.bat；请改成 node.exe + 脚本路径，或安装为可执行文件'
    }
  }
  if (SHELL_META.test(text)) {
    return { ok: false, reason: '沙箱 MCP 命令不能包含 & | < > ^ % 等 shell 元字符' }
  }
  return { ok: true }
}

function base64(value) {
  return Buffer.from(String(value), 'utf8').toString('base64')
}

/**
 * 生成与 child_process.spawn 同签名的函数：忽略调用方传回的 command/args，
 * 改为启动 helper --stdio，由 helper 在沙箱账号下再启动真正的 MCP 服务器。
 */
function createSandboxMcpSpawn({
  account = 'net',
  cwd = '',
  proxyUrl = '',
  extraEnv = {},
  spawnImpl = cp.spawn
} = {}) {
  const acct = account === 'net' ? 'net' : 'offline'
  return (command, args = []) => {
    const checked = assertSandboxMcpCommand(command)
    if (!checked.ok) throw new Error(checked.reason)
    const helper = helperPath()
    if (!fs.existsSync(helper)) {
      throw new Error('沙箱 helper 未安装（设置 → 智能任务 → 命令沙箱）')
    }
    const helperArgs = [
      '--stdio',
      '--account',
      acct === 'net' ? NET_ACCOUNT : SANDBOX_ACCOUNT,
      '--pwfile',
      acct === 'net' ? netPasswordFile() : passwordFile(),
      '--cwd',
      cwd || SWAP_DIR,
      '--exe-b64',
      base64(command)
    ]
    for (const arg of Array.isArray(args) ? args : []) {
      helperArgs.push('--arg-b64', base64(arg))
    }
    const env = { ...sanitizeChildEnv(), ...(extraEnv || {}) }
    if (acct === 'net') Object.assign(env, proxyEnv(proxyUrl))
    for (const [name, value] of Object.entries(env)) {
      helperArgs.push('--env', `${name}=${value}`)
    }
    return spawnImpl(helper, helperArgs, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
  }
}

module.exports = { assertSandboxMcpCommand, createSandboxMcpSpawn }
