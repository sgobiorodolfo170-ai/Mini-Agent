// PowerShell 命令解析：常驻 helper 进程内用 PowerShell 自身 AST 解析，输出命令链 argv。
//
// - 只用于 run_command 的风险判定；解析失败一律返回 ok:false，由调用方回退正则黑名单。
// - 命令文本作为 JSON 数据传入，不拼接进 PowerShell 脚本，避免二次注入。
// - 解析器不可用/超时不自动放行，调用方必须按 fallback 处理。

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const PARSE_TIMEOUT_MS = 2000
const MAX_CACHE = 256
const MAX_WRAPPER_DEPTH = 4

const PARSER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($null -eq $line) { break }',
  '  $id = $null',
  '  try {',
  '    $req = $line | ConvertFrom-Json',
  '    $id = $req.id',
  '    $command = [string]$req.command',
  '    $tokens = $null',
  '    $errors = $null',
  '    $ast = [System.Management.Automation.Language.Parser]::ParseInput($command, [ref]$tokens, [ref]$errors)',
  '    $commands = @()',
  '    $nodes = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true)',
  '    foreach ($node in $nodes) {',
  '      $argv = @()',
  '      foreach ($element in $node.CommandElements) {',
  '        if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) {',
  '          $argv += [string]$element.Value',
  '        } elseif ($element -is [System.Management.Automation.Language.CommandParameterAst]) {',
  '          $argv += ("-" + [string]$element.ParameterName)',
  '        } else {',
  '          $argv += [string]$element.Extent.Text',
  '        }',
  '      }',
  '      $commands += @{ text = [string]$node.Extent.Text; argv = @($argv) }',
  '    }',
  '    $messages = @()',
  '    foreach ($error in $errors) { $messages += [string]$error.Message }',
  '    $response = @{ id = $id; ok = ($errors.Count -eq 0); commands = @($commands); errors = @($messages) }',
  '    [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress -Depth 8))',
  '  } catch {',
  '    $response = @{ id = $id; ok = $false; commands = @(); errors = @([string]$_.Exception.Message) }',
  '    [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress -Depth 8))',
  '  }',
  '}'
].join('\n')

let child = null
let childBuffer = ''
let scriptPath = ''
let nextId = 1
const pending = new Map()
const cache = new Map()

function cacheGet(key) {
  if (!cache.has(key)) return null
  const value = cache.get(key)
  cache.delete(key)
  cache.set(key, value)
  return value
}

function cacheSet(key, value) {
  cache.set(key, value)
  while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value)
}

function ensureScript() {
  if (scriptPath && fs.existsSync(scriptPath)) return scriptPath
  scriptPath = path.join(os.tmpdir(), `miniagent-command-parser-${process.pid}.ps1`)
  fs.writeFileSync(scriptPath, PARSER_SCRIPT, 'utf8')
  return scriptPath
}

function rejectAll(error) {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer)
    entry.reject(error)
  }
  pending.clear()
}

function ensureChild() {
  if (child && !child.killed) return child
  const script = ensureScript()
  child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  childBuffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    childBuffer += chunk
    let index
    while ((index = childBuffer.indexOf('\n')) >= 0) {
      const line = childBuffer
        .slice(0, index)
        .replace(/\r$/, '')
        .replace(/^\uFEFF/, '')
        .trim()
      childBuffer = childBuffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const entry = pending.get(message.id)
      if (!entry) continue
      clearTimeout(entry.timer)
      pending.delete(message.id)
      entry.resolve(message)
    }
  })
  child.stderr.on('data', () => {
    // PowerShell 的 warning/verbose 不进入协议；解析结果以 stdout JSON 为准。
  })
  child.on('error', (error) => {
    rejectAll(error)
    child = null
  })
  child.on('exit', () => {
    rejectAll(new Error('command parser exited'))
    child = null
  })
  child.unref()
  return child
}

function requestParse(command, timeoutMs = PARSE_TIMEOUT_MS) {
  const proc = ensureChild()
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('command parser timeout'))
      try {
        proc.kill()
      } catch {
        // 进程可能已退出
      }
      child = null
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    try {
      proc.stdin.write(`${JSON.stringify({ id, command })}\n`)
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    }
  })
}

function basename(value) {
  const text = String(value || '').trim()
  const name = text.split(/[\\/]/).pop() || ''
  return name.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '')
}

function wrapperArgument(argv, names) {
  for (let index = 1; index < argv.length; index += 1) {
    const token = String(argv[index] || '').toLowerCase()
    if (names.includes(token)) return { index, value: argv[index + 1] }
  }
  return null
}

function decodeEncodedCommand(value) {
  try {
    return Buffer.from(String(value || ''), 'base64').toString('utf16le')
  } catch {
    return ''
  }
}

async function expandCommands(commands, depth = 0, seen = new Set()) {
  if (depth >= MAX_WRAPPER_DEPTH) return commands
  const out = []
  for (const command of commands) {
    out.push(command)
    const argv = Array.isArray(command.argv) ? command.argv.map(String) : []
    if (!argv.length) continue
    const name = basename(argv[0])
    let inner = ''
    if (['powershell', 'pwsh'].includes(name)) {
      const encoded = wrapperArgument(argv, ['-encodedcommand', '-enc', '-e'])
      if (encoded && encoded.value) {
        inner = decodeEncodedCommand(encoded.value)
      } else {
        const direct = wrapperArgument(argv, ['-command', '-c'])
        if (direct && direct.value) inner = String(direct.value)
      }
    } else if (name === 'cmd') {
      const direct = wrapperArgument(argv, ['/c', '/k'])
      if (direct && direct.value) inner = String(direct.value)
    } else if (['bash', 'sh', 'zsh'].includes(name)) {
      const direct = wrapperArgument(argv, ['-c', '-lc'])
      if (direct && direct.value) inner = String(direct.value)
    } else if (name === 'env') {
      const index = argv.findIndex((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token))
      if (index > 0) inner = argv.slice(index).join(' ')
    }
    if (!inner || seen.has(inner)) continue
    seen.add(inner)
    const parsed = await parsePowerShell(inner)
    if (parsed.ok) {
      const expanded = await expandCommands(parsed.commands, depth + 1, seen)
      for (const item of expanded) out.push({ ...item, wrappedBy: command.text })
    } else {
      // 包装器内层无法解析：标记该命令不可判定，让调用方回退正则/逐次确认。
      out.push({ argv: [inner], text: inner, parseError: true, wrappedBy: command.text })
    }
  }
  return out
}

async function parsePowerShell(command, { timeoutMs = PARSE_TIMEOUT_MS } = {}) {
  const raw = String(command == null ? '' : command).trim()
  if (!raw) return { ok: false, commands: [], errors: ['empty command'], source: 'none' }
  if (process.platform !== 'win32') {
    return { ok: false, commands: [], errors: ['unsupported platform'], source: 'fallback' }
  }
  const cached = cacheGet(raw)
  if (cached) return cached
  const encoded = /(?:^|\s)-(?:enc|encodedcommand)\b/i.test(raw)
  try {
    const response = await requestParse(raw, timeoutMs)
    const result = {
      ok: response.ok === true && Array.isArray(response.commands) && response.commands.length > 0,
      commands: Array.isArray(response.commands) ? response.commands : [],
      errors: Array.isArray(response.errors) ? response.errors : [],
      source: 'ast'
    }
    const expanded = result.ok ? await expandCommands(result.commands) : []
    const commands = expanded.length ? expanded : result.commands
    const final = {
      ...result,
      ok: result.ok && commands.every((command) => !command.parseError),
      commands,
      encoded
    }
    cacheSet(raw, final)
    return final
  } catch (error) {
    return {
      ok: false,
      commands: [],
      errors: [String((error && error.message) || error)],
      encoded,
      source: 'fallback'
    }
  }
}

function stop() {
  if (child) {
    try {
      child.kill()
    } catch {
      // 已退出
    }
  }
  child = null
  rejectAll(new Error('command parser stopped'))
  if (scriptPath) {
    try {
      fs.rmSync(scriptPath, { force: true })
    } catch {
      // 临时文件清理失败不影响主流程
    }
    scriptPath = ''
  }
  cache.clear()
}

process.once('exit', stop)

module.exports = {
  PARSE_TIMEOUT_MS,
  MAX_WRAPPER_DEPTH,
  basename,
  decodeEncodedCommand,
  parsePowerShell,
  stop
}
