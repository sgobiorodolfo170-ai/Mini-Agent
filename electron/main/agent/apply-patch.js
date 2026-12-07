// 轻量 apply_patch：解析 Codex 风格的 *** Begin Patch 补丁，支持多文件、多 hunk。
//
// 只做文件内容变更，不执行命令；所有路径仍走 guard 的授权目录与元数据写保护。
// 先全部解析/计算，再统一写入，避免“第一个文件写成功、第二个失败”的半成品。

const fs = require('fs')
const path = require('path')
const { assertAllowed, readFileAllowed, writeFileAllowed } = require('./guard')

const MAX_PATCH_BYTES = 1024 * 1024
const MAX_FILE_BYTES = 2 * 1024 * 1024

function parsePatch(text) {
  const source = String(text == null ? '' : text)
  if (Buffer.byteLength(source) > MAX_PATCH_BYTES) throw new Error('补丁超过 1MB 上限')
  const lines = source.split(/\r?\n/)
  let index = 0
  while (index < lines.length && lines[index].trim() === '') index += 1
  if (lines[index] !== '*** Begin Patch') throw new Error('补丁必须以 *** Begin Patch 开始')
  index += 1

  const operations = []
  while (index < lines.length) {
    const line = lines[index]
    if (line === '*** End Patch') return operations
    if (line.startsWith('*** Add File: ')) {
      const filePath = line.slice('*** Add File: '.length).trim()
      if (!filePath) throw new Error('Add File 缺少路径')
      index += 1
      const content = []
      while (index < lines.length && !lines[index].startsWith('*** ')) {
        if (!lines[index].startsWith('+')) {
          throw new Error(`Add File ${filePath} 的内容行必须以 + 开头`)
        }
        content.push(lines[index].slice(1))
        index += 1
      }
      operations.push({ type: 'add', path: filePath, content: content.join('\n') })
      continue
    }
    if (line.startsWith('*** Update File: ')) {
      const filePath = line.slice('*** Update File: '.length).trim()
      if (!filePath) throw new Error('Update File 缺少路径')
      index += 1
      const hunks = []
      let current = null
      while (index < lines.length && !lines[index].startsWith('*** ')) {
        const hunkLine = lines[index]
        if (hunkLine.startsWith('@@')) {
          current = []
          hunks.push(current)
          index += 1
          continue
        }
        if (!current) throw new Error(`Update File ${filePath} 的 hunk 缺少 @@`)
        if (hunkLine === '' || /^[ +-]/.test(hunkLine)) {
          current.push(hunkLine)
          index += 1
          continue
        }
        throw new Error(`无法识别的补丁行: ${hunkLine.slice(0, 80)}`)
      }
      if (!hunks.length) throw new Error(`Update File ${filePath} 没有 hunk`)
      operations.push({ type: 'update', path: filePath, hunks })
      continue
    }
    if (line.startsWith('*** Delete File: ')) {
      throw new Error('apply_patch 暂不支持删除文件，请使用 run_command 并逐次确认')
    }
    if (line.trim() === '') {
      index += 1
      continue
    }
    throw new Error(`无法识别的补丁指令: ${line.slice(0, 80)}`)
  }
  throw new Error('补丁缺少 *** End Patch')
}

function hunkSides(hunk) {
  const before = []
  const after = []
  for (const raw of hunk) {
    if (raw === '') continue
    const marker = raw[0]
    const content = raw.slice(1)
    if (marker === ' ') {
      before.push(content)
      after.push(content)
    } else if (marker === '-') {
      before.push(content)
    } else if (marker === '+') {
      after.push(content)
    }
  }
  return { before, after }
}

function findSequence(lines, wanted, start) {
  if (!wanted.length) return -1
  for (let index = Math.max(0, start); index + wanted.length <= lines.length; index += 1) {
    let matched = true
    for (let offset = 0; offset < wanted.length; offset += 1) {
      if (lines[index + offset] !== wanted[offset]) {
        matched = false
        break
      }
    }
    if (matched) return index
  }
  return -1
}

function applyHunks(text, hunks, filePath) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  let cursor = 0
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const { before, after } = hunkSides(hunks[hunkIndex])
    if (!before.length) throw new Error(`hunk ${hunkIndex + 1} 缺少上下文或删除行，无法定位`)
    const at = findSequence(lines, before, cursor)
    if (at < 0) {
      throw new Error(
        `hunk ${hunkIndex + 1} 在 ${filePath} 中找不到匹配上下文（从第 ${cursor + 1} 行起）`
      )
    }
    lines.splice(at, before.length, ...after)
    cursor = at + after.length
  }
  return lines.join(eol)
}

function resolveTarget(workingDir, filePath) {
  const target = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(String(workingDir || '.'), filePath)
  return target
}

function applyPatch({ patch, workingDir, authorizedDirs } = {}) {
  const operations = parsePatch(patch)
  if (!operations.length) throw new Error('补丁没有文件操作')
  const dirs = Array.isArray(authorizedDirs) ? authorizedDirs : []
  const changes = []

  for (const op of operations) {
    const target = resolveTarget(workingDir, op.path)
    const real = assertAllowed(dirs, target)
    if (op.type === 'add') {
      if (fs.existsSync(real)) throw new Error(`Add File 目标已存在: ${op.path}`)
      changes.push({ type: 'add', path: op.path, target, content: op.content })
      continue
    }
    const buffer = readFileAllowed(dirs, target, MAX_FILE_BYTES)
    if (!buffer) throw new Error(`文件过大或不可读（>2MB）: ${op.path}`)
    const original = buffer.toString('utf8')
    if (original.includes('\0')) throw new Error(`拒绝修改二进制文件: ${op.path}`)
    const next = applyHunks(original, op.hunks, op.path)
    if (next === original) throw new Error(`补丁未改变文件内容: ${op.path}`)
    changes.push({ type: 'update', path: op.path, target, content: next })
  }

  for (const change of changes) {
    writeFileAllowed(dirs, change.target, change.content)
  }
  return `已应用补丁：${changes
    .map((change) => `${change.type === 'add' ? '新增' : '修改'} ${change.path}`)
    .join('；')}`
}

module.exports = { parsePatch, applyHunks, applyPatch }
