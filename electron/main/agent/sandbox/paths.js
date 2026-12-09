// 命令沙箱 · 阶段 1：路径与常量（单一来源，setup 与 executor 共用）。
const fs = require('fs')
const path = require('path')

const SANDBOX_ACCOUNT = 'MiniAgentSandbox'
// 阶段 3 联网档账号：端口级放行（80/443/DNS），文件边界与离线账号同构（D3/D4）
const NET_ACCOUNT = 'MiniAgentSandboxNet'
// 域名白名单代理（E3）：联网账号的唯一出口。端口写死便于防火墙规则幂等；
// 被占用时联网命令 fail closed，不会退回直连。
const NET_PROXY_HOST = '127.0.0.1'
const NET_PROXY_PORT = 17890
const SANDBOX_GROUP = 'MiniAgentSandboxUsers'
const SWAP_DIR = 'C:\\ProgramData\\MiniAgentSandbox'

function sandboxDir() {
  const { app } = require('electron')
  return path.join(app.getPath('userData'), 'sandbox')
}

function helperPath() {
  return path.join(sandboxDir(), 'sandbox-helper.exe')
}

function passwordFile() {
  return path.join(sandboxDir(), 'offline.password')
}

function netPasswordFile() {
  return path.join(sandboxDir(), 'net.password')
}

function setupResultFile() {
  return path.join(sandboxDir(), 'setup-result.json')
}

function ensuredDirsFile() {
  return path.join(sandboxDir(), 'ensured-dirs.json')
}

// helper.cs 的位置：开发态在仓库内；打包后随 extraResources 落在
// resources/sandbox-helper/helper.cs（见 electron-builder.yml）。
function helperSourcePath() {
  const { app } = require('electron')
  if (app.isPackaged) return path.join(process.resourcesPath, 'sandbox-helper', 'helper.cs')
  return path.join(app.getAppPath(), 'electron', 'main', 'agent', 'sandbox', 'helper.cs')
}

function isReady() {
  try {
    return fs.existsSync(helperPath()) && fs.existsSync(passwordFile()) && fs.existsSync(SWAP_DIR)
  } catch {
    return false
  }
}

module.exports = {
  SANDBOX_ACCOUNT,
  NET_ACCOUNT,
  NET_PROXY_HOST,
  NET_PROXY_PORT,
  SANDBOX_GROUP,
  SWAP_DIR,
  sandboxDir,
  helperPath,
  passwordFile,
  netPasswordFile,
  setupResultFile,
  ensuredDirsFile,
  helperSourcePath,
  isReady
}
