// 草图的位图产物：缩略图（PNG）与整页导出（PNG / PDF）。
//
// 复用画布导出的离屏渲染器（`canvas/export.render`），所以这里只解决三件事：
// 1. 给渲染器的 HTML 必须是"已内联、已净化"的成品，不能让它去加载相对资源；
// 2. 缩略图按 `id + updatedAt + 宽度` 缓存，草图改动后自动失效；
// 3. 输出尺寸自己算，并显式拒绝超过 8000px 的请求。
const fs = require('node:fs')
const path = require('node:path')
const exporter = require('../canvas/export')
const bundle = require('./bundle')
const sanitize = require('./sanitize')

const THUMB_WIDTH = 640

/** 缩略图缓存目录：userData/artifacts/<id>/thumbs/，跟着草图一起删。 */
function thumbFile(dir, width) {
  return path.join(dir, 'thumbs', `thumb-${width}.png`)
}

/** 补 viewport 与零边距：草图自己可能没写 `body{margin:0}`，否则渲染器会截到白边。 */
function wrap(html, width) {
  const head = `<meta name="viewport" content="width=${width}, initial-scale=1">`
  const style = '<style>html,body{margin:0;padding:0;}html{width:' + width + 'px;}</style>'
  if (/<head[^>]*>/i.test(html))
    return html.replace(/<head([^>]*)>/i, (all) => `${all}${head}${style}`)
  return `<!doctype html><html><head>${head}${style}</head><body>${html}</body></html>`
}

/**
 * 渲染草图整页。`outWidth/outHeight` 是输出像素尺寸；内容仍按 `width × height` 排版，
 * 用 CSS zoom 放大，避免逐像素拉伸导致文字发虚。
 */
async function renderArtifact({ dir, html, width, height, outWidth, outHeight, format = 'png' }) {
  const targetWidth = Math.max(1, Math.round(outWidth || width))
  const targetHeight = Math.max(1, Math.round(outHeight || height))
  if (targetWidth > exporter.MAX_SIDE || targetHeight > exporter.MAX_SIDE) {
    return {
      ok: false,
      reason: `导出尺寸过大（${targetWidth}×${targetHeight}），请调小草图尺寸`
    }
  }
  const inlined = bundle.bundleHtml({ dir, html, strict: true })
  if (!inlined.ok) return { ok: false, reason: inlined.reason }
  const checked = sanitize.inspect(inlined.html, { maxBytes: 20 * 1024 * 1024 })
  if (!checked.ok) {
    return { ok: false, reason: `内容未通过检查：${sanitize.describe(checked.issues)}` }
  }
  const zoom = Math.abs(targetWidth / Math.max(1, width) - 1) > 0.001
  const page = wrap(
    `${zoom ? `<style>html{zoom:${targetWidth / Math.max(1, width)};}</style>` : ''}${inlined.html}`,
    width
  )
  const result = await exporter.render({
    html: page,
    width: targetWidth,
    height: targetHeight,
    format
  })
  if (!result.ok) return result
  if (format === 'pdf') return { ok: true, buffer: result.buffer, width, height, format }
  const data = result.chunks ? joinChunks(result.chunks, targetWidth, targetHeight) : result.buffer
  if (!data) return { ok: false, reason: '拼接渲染分块失败' }
  return { ok: true, buffer: data, width: targetWidth, height: targetHeight, format }
}

/** 分块截图拼回整图（与 canvas/export 里的拼接逻辑同一口径）。 */
function joinChunks(chunks, width, height) {
  const { nativeImage } = require('electron')
  const canvas = Buffer.alloc(width * height * 4)
  for (const chunk of chunks) {
    const bitmap = chunk.image.toBitmap()
    const size = chunk.image.getSize()
    for (let row = 0; row < size.height; row += 1) {
      const src = row * size.width * 4
      const dst = ((chunk.y + row) * width + chunk.x) * 4
      bitmap.copy(canvas, dst, src, src + size.width * 4)
    }
  }
  return nativeImage.createFromBitmap(canvas, { width, height }).toPNG()
}

function readIfExists(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size === 0) return null
    return fs.readFileSync(file)
  } catch {
    return null
  }
}

/**
 * 缩略图：按 `updatedAt + 宽度` 缓存。
 * 缓存键里放 updatedAt 是关键——否则改了草图还显示旧图，比不显示更容易误导。
 */
async function thumbnail({ dir, html, width, height, updatedAt, maxWidth = THUMB_WIDTH }) {
  const target = Math.min(THUMB_WIDTH, Math.max(120, Math.round(maxWidth)))
  const file = thumbFile(dir, target)
  const keyFile = `${file}.key`
  const key = `${updatedAt}|${target}`
  const cachedBytes = readIfExists(file)
  const cachedKey = readIfExists(keyFile)
  if (cachedBytes && cachedKey && cachedKey.toString('utf8') === key) {
    return {
      ok: true,
      dataUrl: `data:image/png;base64,${cachedBytes.toString('base64')}`,
      cached: true
    }
  }
  const ratio = sizeRatio(width, height)
  const scale = Math.min(1, target / Math.max(1, width))
  const rendered = await renderArtifact({
    dir,
    html,
    width,
    height,
    outWidth: Math.round(width * scale),
    outHeight: Math.round(height * scale * ratio),
    format: 'png'
  })
  if (!rendered.ok) return rendered
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rendered.buffer)
  fs.writeFileSync(keyFile, key, 'utf8')
  return {
    ok: true,
    dataUrl: `data:image/png;base64,${rendered.buffer.toString('base64')}`,
    width: rendered.width,
    height: rendered.height,
    cached: false
  }
}

/** 宽高都合法时才照原比例；非法尺寸按 1 处理，避免输出 0 像素的图。 */
function sizeRatio(width, height) {
  return width > 0 && height > 0 ? height / width : 1
}

/** 删草图时连缩略图一起清；失败不算错误（目录随后会被整份删除）。 */
function clearThumbs(dir) {
  try {
    fs.rmSync(path.join(dir, 'thumbs'), { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

module.exports = {
  THUMB_WIDTH,
  renderArtifact,
  thumbnail,
  clearThumbs,
  thumbFile
}
