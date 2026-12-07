// 项目级指令发现：从项目根到当前工作目录收集 AGENTS.md / AGENTS.override.md。
// - 同一目录有 AGENTS.override.md 时覆盖 AGENTS.md；
// - 不越过项目根；Worktree 场景只读项目根与工作区根；
// - 所有读取仍走 guard 的授权目录校验。

const fs = require('fs')
const path = require('path')
const { readFileAllowed } = require('./guard')

const DEFAULT_MAX_BYTES = 32 * 1024
const OVERRIDE_NAME = 'AGENTS.override.md'
const AGENTS_NAME = 'AGENTS.md'

function isInside(root, target) {
  if (!root || !target) return false
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function instructionDirs(root, cwd) {
  const dirs = []
  const seen = new Set()
  const add = (dir) => {
    if (!dir) return
    const key = path.resolve(dir).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    dirs.push(path.resolve(dir))
  }
  add(root)
  if (!cwd) return dirs
  const start = path.resolve(cwd)
  if (!root) {
    add(start)
    return dirs
  }
  const base = path.resolve(root)
  if (isInside(base, start)) {
    let current = base
    const rel = path.relative(base, start)
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment)
      add(current)
    }
  } else {
    // Worktree / 外部工作区：只补工作区根，不向上越过项目根。
    add(start)
  }
  return dirs
}

function pickInstructionFile(dir) {
  const override = path.join(dir, OVERRIDE_NAME)
  if (fs.existsSync(override)) return override
  const agents = path.join(dir, AGENTS_NAME)
  if (fs.existsSync(agents)) return agents
  return null
}

function loadProjectInstructions({ root, cwd, authorizedDirs, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const dirs = instructionDirs(root, cwd)
  const allowed = Array.isArray(authorizedDirs) && authorizedDirs.length ? authorizedDirs : dirs
  const parts = []
  const files = []
  let used = 0
  for (const dir of dirs) {
    const file = pickInstructionFile(dir)
    if (!file) continue
    let buffer
    try {
      buffer = readFileAllowed(allowed, file, Math.max(64 * 1024, maxBytes * 4))
    } catch {
      continue
    }
    if (!buffer) continue
    const text = buffer.toString('utf8').trim()
    if (!text) continue
    const label = root && isInside(root, dir) ? path.relative(root, dir) || '.' : dir
    const block = `# ${label}\n${text}`
    if (used + block.length > maxBytes) {
      const remaining = Math.max(0, maxBytes - used)
      if (remaining > 0) {
        parts.push(`${block.slice(0, remaining)}\n…（项目指令超过 ${maxBytes} 字节预算，已截断）`)
        files.push(file)
      }
      break
    }
    parts.push(block)
    files.push(file)
    used += block.length + 2
  }
  return { text: parts.join('\n\n'), files }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  OVERRIDE_NAME,
  AGENTS_NAME,
  instructionDirs,
  loadProjectInstructions
}
