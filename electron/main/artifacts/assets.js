// 草图素材：把用户选的图片/字体落进 artifact 自己的 assets/ 目录。
//
// 与画布图片同一取舍：
// - 文档只存相对路径，不存字节；
// - 按**字节**嗅探格式，不信任声明的 MIME 或扩展名（扩展名伪造是"把任意文件
//   当资源写进去"的常见路径）；
// - 文件名由服务签发（安全字符 + 唯一后缀），不接受调用方给的任意名字——
//   否则 `../` 或保留名（CON/NUL）会写到目录外或在 Windows 上直接失败。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const bundle = require('./bundle')

const MAX_ASSET_BYTES = bundle.MAX_ASSET_BYTES
const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'font/woff': '.woff',
  'font/woff2': '.woff2',
  'font/ttf': '.ttf',
  'font/otf': '.otf'
}

function assetsDir(dir) {
  return path.join(dir, 'assets')
}

/** 只留安全字符：中文原样保留（Windows 与浏览器都支持），其它替换成 `-`。 */
function safeLabel(name) {
  const base = String(name || '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 40)
  return base || 'asset'
}

/**
 * 写入一个素材。返回 `{ ok, name, relative, bytes, mime }`。
 * `relative` 是相对 artifact 根目录的路径（`assets/xxx.png`），可直接写进 HTML。
 */
function saveAsset({ dir, dataUrl, buffer, name } = {}) {
  let bytes = buffer
  if (!bytes && typeof dataUrl === 'string') {
    const match = /^data:([a-z/+.-]+);base64,([\s\S]+)$/i.exec(dataUrl)
    if (!match) return { ok: false, reason: '素材必须是 data URL' }
    bytes = Buffer.from(match[2], 'base64')
  }
  if (!bytes || bytes.length === 0) return { ok: false, reason: '素材内容为空' }
  if (bytes.length > MAX_ASSET_BYTES) {
    return { ok: false, reason: `单个素材超过 ${MAX_ASSET_BYTES / 1024 / 1024}MB` }
  }
  const mime = bundle.sniffMime(bytes)
  if (!mime || !EXT_BY_MIME[mime]) {
    return { ok: false, reason: '只支持 PNG / JPEG / GIF / WebP / SVG 与 woff/woff2/ttf/otf' }
  }
  if (mime === 'image/svg+xml') {
    const text = bytes.toString('utf8')
    if (/<\s*script\b/i.test(text) || /\son[a-z]+\s*=/i.test(text)) {
      return { ok: false, reason: 'SVG 内含脚本或事件属性' }
    }
    if (/<\s*foreignObject\b/i.test(text)) return { ok: false, reason: 'SVG 内含 foreignObject' }
  }
  const target = assetsDir(dir)
  fs.mkdirSync(target, { recursive: true })
  // 文件名带随机后缀：避免覆盖同名文件，也避免把用户的名字当路径用
  const suffix = crypto.randomBytes(4).toString('hex')
  const fileName = `${safeLabel(name)}-${suffix}${EXT_BY_MIME[mime]}`
  const file = path.join(target, fileName)
  try {
    // wx：同名即失败，绝不静默覆盖
    fs.writeFileSync(file, bytes, { flag: 'wx' })
  } catch (error) {
    return { ok: false, reason: String((error && error.message) || error) }
  }
  return {
    ok: true,
    name: fileName,
    relative: `assets/${fileName}`,
    bytes: bytes.length,
    mime
  }
}

/** 列出已上传素材。只读目录，不碰内容。 */
function listAssets(dir) {
  let names = []
  try {
    names = fs.readdirSync(assetsDir(dir), { withFileTypes: true })
  } catch {
    return []
  }
  return names
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map((entry) => {
      const file = path.join(assetsDir(dir), entry.name)
      let size = 0
      try {
        size = fs.statSync(file).size
      } catch {
        size = 0
      }
      return { name: entry.name, relative: `assets/${entry.name}`, bytes: size }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** 删除一个素材：只允许删 assets/ 下的直接子文件（不接受子目录或越界名）。 */
function removeAsset({ dir, name } = {}) {
  const clean = String(name || '')
  if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
    return { ok: false, reason: '素材名无效' }
  }
  const file = path.join(assetsDir(dir), clean)
  const base = path.resolve(assetsDir(dir))
  if (!path.resolve(file).startsWith(base + path.sep)) {
    return { ok: false, reason: '素材名无效' }
  }
  try {
    fs.rmSync(file)
  } catch {
    return { ok: false, reason: '素材不存在' }
  }
  return { ok: true }
}

module.exports = {
  MAX_ASSET_BYTES,
  EXT_BY_MIME,
  safeLabel,
  saveAsset,
  listAssets,
  removeAsset
}
