// 画布图片存储：图片字节按项目落在 userData/canvas-images/<projectId>/。
// 文档里只存 imageId 与原始尺寸（与 Onlook 的 blob store 同一取舍：字节不进文档）。
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif'
}

function sniffMime(buffer) {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
    return 'image/jpeg'
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp'
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString('ascii').startsWith('GIF8'))
    return 'image/gif'
  return null
}

function idFor() {
  return crypto.randomUUID()
}

function dirFor(root, projectId) {
  // projectId 来自数据库主键（UUID）；仍做一次白名单化的路径片段校验，避免 ../ 之类的拼装。
  const safe = String(projectId || '').replace(/[^a-zA-Z0-9._-]/g, '')
  if (!safe) throw new Error('项目 id 无效')
  return path.join(root, safe)
}

/**
 * 保存 data URL 或 Buffer。返回 { ok, imageId, mime, size } 或 { ok:false, reason }。
 * 原始尺寸由渲染层测量后回传（主进程不引图像库，保持零原生依赖）。
 */
function saveImage({ root, projectId, dataUrl, buffer }) {
  let bytes = buffer
  if (!bytes && typeof dataUrl === 'string') {
    const match = /^data:([a-z/+.-]+);base64,([\s\S]+)$/i.exec(dataUrl)
    if (!match) return { ok: false, reason: '图片必须是 data URL' }
    bytes = Buffer.from(match[2], 'base64')
  }
  if (!bytes || bytes.length === 0) return { ok: false, reason: '图片内容为空' }
  if (bytes.length > MAX_IMAGE_BYTES)
    return { ok: false, reason: `图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB` }
  const mime = sniffMime(bytes)
  if (!mime) return { ok: false, reason: '只支持 PNG / JPEG / WebP / GIF' }
  const dir = dirFor(root, projectId)
  fs.mkdirSync(dir, { recursive: true })
  const imageId = idFor()
  fs.writeFileSync(path.join(dir, `${imageId}${EXT_BY_MIME[mime]}`), bytes, { flag: 'wx' })
  return { ok: true, imageId, mime, size: bytes.length }
}

function findFile(root, projectId, imageId) {
  const dir = dirFor(root, projectId)
  const id = String(imageId || '')
  if (!/^[a-f0-9-]{36}$/i.test(id)) return null
  for (const ext of Object.values(EXT_BY_MIME)) {
    const file = path.join(dir, `${id}${ext}`)
    if (fs.existsSync(file)) return file
  }
  return null
}

/** 读成 data URL，供渲染层直接 <img src>；渲染层拿不到文件系统路径。 */
function readImage({ root, projectId, imageId, maxBytes = MAX_IMAGE_BYTES }) {
  const file = findFile(root, projectId, imageId)
  if (!file) return { ok: false, reason: '图片不存在' }
  const bytes = fs.readFileSync(file)
  if (bytes.length > maxBytes) return { ok: false, reason: '图片过大' }
  const mime = sniffMime(bytes)
  if (!mime) return { ok: false, reason: '图片格式无法识别' }
  return {
    ok: true,
    dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    size: bytes.length
  }
}

/** 文档里已经没有引用的图片：删除页/节点后回收，避免目录只增不减。 */
function pruneImages({ root, projectId, keepIds }) {
  const dir = dirFor(root, projectId)
  let removed = 0
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  const keep = new Set((keepIds || []).map(String))
  for (const name of names) {
    const imageId = name.replace(/\.[a-z]+$/i, '')
    if (keep.has(imageId)) continue
    try {
      fs.rmSync(path.join(dir, name))
      removed += 1
    } catch {
      // 被占用就下次再删
    }
  }
  return removed
}

module.exports = { MAX_IMAGE_BYTES, saveImage, readImage, pruneImages, sniffMime, dirFor }
