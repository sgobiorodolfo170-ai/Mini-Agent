const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

function isInside(root, target) {
  const rel = path.relative(root, target)
  return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function saveAttachment(png, dir) {
  if (!png || !png.length) throw new Error('截图数据为空')
  fs.mkdirSync(dir, { recursive: true })
  const now = new Date()
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
  const name = `截图-${stamp}-${crypto.randomUUID().slice(0, 8)}.png`
  const file = path.join(dir, name)
  fs.writeFileSync(file, png, { flag: 'wx' })
  return { path: file, name }
}

function isAttachmentPath(filePath, dir) {
  if (typeof filePath !== 'string' || !filePath) return false
  try {
    const root = fs.realpathSync(dir)
    const target = fs.realpathSync(filePath)
    return (
      isInside(root, target) &&
      path.extname(target).toLowerCase() === '.png' &&
      fs.statSync(target).isFile()
    )
  } catch {
    return false
  }
}

function cleanupAttachments(dir, maxAgeMs = 24 * 60 * 60 * 1000) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  const cutoff = Date.now() - maxAgeMs
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const file = path.join(dir, entry.name)
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.unlinkSync(file)
        removed += 1
      }
    } catch {
      // 单个文件被占用或已删除时，不影响其他临时附件清理。
    }
  }
  return removed
}

module.exports = { saveAttachment, isAttachmentPath, cleanupAttachments }
