// 把 artifact 目录里的相对资源内联进 HTML，产出可离线打开的单文件。
//
// 只认 artifact 自己的目录：相对引用一律相对 artifact 根解析（`assets/a.png` →
// root/<id>/assets/a.png），`pages/` 只表示页面文件位置，不参与解析。这与目录树一致，
// 也避免"画布用 srcdoc 渲染时相对路径按主窗口 origin 解析"的错位。
//
// 越界一律不读盘：`..`、绝对路径、盘符、百分号编码绕过、符号链接指向目录外，都会在
// resolveInside 里被拒。体积按"单资源 / 原始合计 / 成品"三层限制。
const fs = require('node:fs')
const path = require('node:path')
const sanitize = require('./sanitize')

const MAX_ASSET_BYTES = 4 * 1024 * 1024
const MAX_SOURCE_BYTES = 12 * 1024 * 1024
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024
const MAX_CSS_DEPTH = 4

/** 按字节嗅探，不信扩展名：扩展名伪造是"把任意文件当图片导出"的常见路径。 */
function sniffMime(buffer) {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
    return 'image/jpeg'
  if (buffer.length >= 6 && buffer.subarray(0, 6).toString('ascii').startsWith('GIF8'))
    return 'image/gif'
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp'
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'wOFF') return 'font/woff'
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'wOF2') return 'font/woff2'
  if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0x00010000) return 'font/ttf'
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'OTTO') return 'font/otf'
  const head = buffer.subarray(0, 512).toString('utf8').trimStart()
  if (head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!DOCTYPE svg')) {
    return 'image/svg+xml'
  }
  return null
}

/**
 * 解析相对引用到 artifact 目录内。越界返回 null（调用方按"缺失"处理）。
 * `~` 与 `%2e%2e` 之类先解码再判断，避免编码绕过。文件不存在时仍返回目标路径，
 * 让调用方报"资源不存在"而不是含混的"路径越界"。
 */
function resolveInside(dir, ref) {
  let clean = String(ref == null ? '' : ref).trim()
  if (!clean) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return null
  if (clean.startsWith('//') || clean.startsWith('#')) return null
  const cut = clean.search(/[?#]/)
  if (cut >= 0) clean = clean.slice(0, cut)
  try {
    clean = decodeURIComponent(clean)
  } catch {
    return null
  }
  if (clean.includes('\u0000')) return null
  if (/^[a-z]:[\\/]/i.test(clean) || clean.startsWith('\\\\')) return null
  const relative = clean.replace(/^[\\/]+/, '')
  if (!relative) return null
  const target = path.resolve(dir, relative)
  const base = path.resolve(dir)
  if (!target.startsWith(base + path.sep)) return null
  // 符号链接可能指到目录外：存在时用真实路径再判一次
  let real
  try {
    real = fs.realpathSync(target)
  } catch {
    return target
  }
  let realBase
  try {
    realBase = fs.realpathSync(base)
  } catch {
    return null
  }
  if (!real.startsWith(realBase + path.sep)) return null
  return real
}

function toDataUri(mime, bytes) {
  return `data:${mime};base64,${bytes.toString('base64')}`
}

/** SVG 内联成 data URI 后脚本不会执行，但仍拒绝带脚本的 SVG，避免"导出件里躺着脚本"。 */
function svgIsSafe(text) {
  if (/<\s*script\b/i.test(text)) return false
  if (/<\s*foreignObject\b/i.test(text)) return false
  if (/\son[a-z]+\s*=/i.test(text)) return false
  if (/(?:href|src)\s*=\s*["']?\s*(?:javascript|data:text)/i.test(text)) return false
  return true
}

function createBudget() {
  // texts：文本型资源（CSS/SVG）的原文，交给隐私扫描用；base64 资源不扫。
  return { source: 0, inlined: 0, missing: [], files: new Set(), texts: [] }
}

/**
 * 读一个相对资源并转成 data URI。返回 { ok, dataUri, reason }。
 * 同一文件在一个页面里多次引用只算一次原始体积。
 *
 * `dirs` 是候选根：CSS 里的相对地址先按样式表所在目录解析（标准语义），
 * 找不到再回退到 artifact 根，避免"样式表放在 assets/ 却按根写路径"这种两难。
 */
function readAsset({ dirs, ref, budget }) {
  const list = Array.isArray(dirs) ? dirs : [dirs]
  let file = null
  let exists = false
  for (const candidate of list) {
    const resolved = resolveInside(candidate, ref)
    if (!resolved) continue
    exists = true
    try {
      if (fs.statSync(resolved).isFile()) {
        file = resolved
        break
      }
    } catch {
      // 换下一个候选根
    }
  }
  if (!file) return { ok: false, reason: exists ? '资源不存在' : '路径越界或不受支持' }
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return { ok: false, reason: '资源不存在' }
  }
  if (stat.size > MAX_ASSET_BYTES) return { ok: false, reason: '单个资源超过 4MB' }
  const bytes = fs.readFileSync(file)
  const mime = sniffMime(bytes)
  if (!mime) return { ok: false, reason: '无法识别的资源格式' }
  if (mime === 'image/svg+xml') {
    const svg = bytes.toString('utf8')
    if (!svgIsSafe(svg)) return { ok: false, reason: 'SVG 内含脚本或事件属性' }
    if (!budget.files.has(file)) budget.texts.push({ source: file, text: svg })
  }
  if (!budget.files.has(file)) {
    budget.source += bytes.length
    budget.files.add(file)
    if (budget.source > MAX_SOURCE_BYTES) return { ok: false, reason: '资源合计超过 12MB' }
  }
  budget.inlined += 1
  return { ok: true, dataUri: toDataUri(mime, bytes), file }
}

/**
 * 递归处理 CSS：先 @import，再 url()。环与深度都有限制，避免自引用把内存打满。
 * `dirs` 的优先级：样式表所在目录 → artifact 根（@import 的引用同理）。
 */
function inlineCss({ css, dirs, baseFile, budget, depth = 0, chain = new Set() }) {
  if (depth > MAX_CSS_DEPTH) return { ok: false, reason: 'CSS @import 嵌套过深' }
  let text = String(css || '')
  let ok = true

  text = text.replace(
    /@import\s+(?:url\(\s*(["']?)([^)]*?)\1\s*\)|(["'])([^"']*?)\3)([^;]*);?/gi,
    (_all, _q1, url1, _q2, url2) => {
      const ref = url1 || url2
      let file = null
      for (const candidate of dirs) {
        const resolved = resolveInside(candidate, ref)
        if (resolved && fs.existsSync(resolved)) {
          file = resolved
          break
        }
      }
      if (!file || chain.has(file)) {
        ok = false
        return ''
      }
      let imported
      try {
        imported = fs.readFileSync(file, 'utf8')
      } catch {
        ok = false
        return ''
      }
      const nextChain = new Set(chain)
      nextChain.add(file)
      if (!budget.files.has(file)) budget.texts.push({ source: file, text: imported })
      const nested = inlineCss({
        css: imported,
        dirs: [path.dirname(file), dirs[dirs.length - 1]],
        baseFile: file,
        budget,
        depth: depth + 1,
        chain: nextChain
      })
      if (!nested.ok) ok = false
      return nested.css
    }
  )

  text = text.replace(/url\(\s*(["']?)([^)]*?)\1\s*\)/gi, (all, _quote, ref) => {
    const trimmed = String(ref || '').trim()
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('#')) return all
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      ok = false
      return all
    }
    const asset = readAsset({ dirs, ref: trimmed, budget })
    if (!asset.ok) {
      ok = false
      budget.missing.push({ ref: trimmed, file: baseFile, reason: asset.reason })
      return all
    }
    // 不加引号：同一个替换结果要能放进 <style> 与 style="..." 两种上下文
    return `url(${asset.dataUri})`
  })

  return { ok, css: text }
}

/** 与净化器共用同一份 srcset 解析：data URI 里的逗号不能被当成分隔符。 */
const parseSrcset = sanitize.parseSrcset

function buildSrcset(entries) {
  return entries
    .map((entry) => (entry.descriptor ? `${entry.url} ${entry.descriptor}` : entry.url))
    .join(', ')
}

const IMAGE_ATTRS = new Set(['src', 'poster', 'background'])
const LINK_ATTRS = new Set(['href'])

/**
 * 内联。`strict: true`（导出）时缺资源即失败；`false`（画布预览）保留原引用并回报
 * missing，让预览尽量显示而不是整块空白。
 */
function bundleHtml({ dir, html, strict = true } = {}) {
  const source = String(html == null ? '' : html)
  const budget = createBudget()
  const replacements = []
  let cssCount = 0
  let assetCount = 0
  const failures = []

  const fail = (ref, reason) => {
    budget.missing.push({ ref, file: null, reason })
    failures.push(`${ref}：${reason}`)
  }

  for (const tag of sanitize.scanTags(source)) {
    if (tag.closing) continue

    if (tag.name === 'link') {
      const rel = (tag.attrs.find((a) => a.name === 'rel') || {}).value || ''
      const type = rel.toLowerCase()
      const isStylesheet = /\bstylesheet\b/.test(type)
      const isIcon = /\b(?:icon|apple-touch-icon|shortcut)\b/.test(type)
      if (!isStylesheet && !isIcon) continue
      const href = tag.attrs.find((a) => a.name === 'href')
      if (!href || href.value == null) continue
      if (isStylesheet) {
        const file = resolveInside(dir, href.value)
        if (!file) {
          fail(href.value, '样式表路径越界或不受支持')
          continue
        }
        let css
        try {
          css = fs.readFileSync(file, 'utf8')
        } catch {
          fail(href.value, '样式表不存在')
          continue
        }
        budget.texts.push({ source: file, text: css })
        const inlined = inlineCss({
          css,
          dirs: [path.dirname(file), dir],
          baseFile: file,
          budget,
          chain: new Set([file])
        })
        if (!inlined.ok) {
          fail(href.value, inlined.reason || '样式表内联失败')
          if (strict) continue
        }
        cssCount += 1
        // `</style>` 出现在 CSS 文本里会提前闭合：转义后浏览器仍按原字符串解析
        const safeCss = inlined.css.replace(/<\/style/gi, '<\\/style')
        replacements.push({ start: tag.start, end: tag.end, text: `<style>${safeCss}</style>` })
        continue
      }
      // 图标：按普通资源内联
      const asset = readAsset({ dirs: [dir], ref: href.value, budget })
      if (!asset.ok) {
        fail(href.value, asset.reason)
        continue
      }
      assetCount += 1
      replacements.push({
        start: href.valueStart,
        end: href.valueEnd,
        text: asset.dataUri
      })
      continue
    }

    if (tag.name === 'style' && tag.inner) {
      const inlined = inlineCss({
        css: tag.inner,
        dirs: [dir],
        baseFile: 'index.html',
        budget
      })
      if (!inlined.ok) {
        fail('内联 <style>', inlined.reason || '样式内联失败')
        if (strict) continue
      }
      cssCount += 1
      const safeCss = inlined.css.replace(/<\/style/gi, '<\\/style')
      replacements.push({ start: tag.innerStart, end: tag.innerEnd, text: safeCss })
      continue
    }

    for (const attr of tag.attrs) {
      if (attr.value == null) continue
      if (attr.name === 'style') {
        const inlined = inlineCss({
          css: attr.value,
          dirs: [dir],
          baseFile: 'index.html',
          budget
        })
        if (!inlined.ok) {
          fail('内联 style 属性', inlined.reason || '样式内联失败')
          if (strict) continue
        }
        replacements.push({ start: attr.valueStart, end: attr.valueEnd, text: inlined.css })
        continue
      }
      if (attr.name === 'srcset') {
        const entries = parseSrcset(attr.value)
        let changed = false
        for (const entry of entries) {
          if (!entry.url || entry.url.startsWith('data:')) continue
          if (/^[a-z][a-z0-9+.-]*:/i.test(entry.url)) {
            fail(entry.url, '不支持的外部地址')
            continue
          }
          const asset = readAsset({ dirs: [dir], ref: entry.url, budget })
          if (!asset.ok) {
            fail(entry.url, asset.reason)
            continue
          }
          entry.url = asset.dataUri
          changed = true
          assetCount += 1
        }
        if (changed) {
          replacements.push({
            start: attr.valueStart,
            end: attr.valueEnd,
            text: buildSrcset(entries)
          })
        }
        continue
      }
      const wanted =
        (IMAGE_ATTRS.has(attr.name) && attr.name !== 'href') ||
        (attr.name === 'href' && LINK_ATTRS.has(attr.name) && tag.name === 'link') ||
        (attr.name === 'href' && tag.name === 'image')
      if (!wanted) continue
      const value = String(attr.value).trim()
      if (!value || value.startsWith('data:') || value.startsWith('#')) continue
      // 绝对地址不是"已经内联"，而是"内联不了"：静默跳过会让导出件里留下本机路径。
      if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
        fail(value, '不支持的外部地址')
        continue
      }
      const asset = readAsset({ dirs: [dir], ref: value, budget })
      if (!asset.ok) {
        fail(value, asset.reason)
        continue
      }
      assetCount += 1
      replacements.push({ start: attr.valueStart, end: attr.valueEnd, text: asset.dataUri })
    }
  }

  // 从后往前替换，前面的偏移才不会被改乱；同一位置有重叠时保留更靠后的一个。
  replacements.sort((a, b) => b.start - a.start)
  let output = source
  let lastStart = Number.POSITIVE_INFINITY
  for (const item of replacements) {
    if (item.end > lastStart) continue
    output = output.slice(0, item.start) + item.text + output.slice(item.end)
    lastStart = item.start
  }

  const missing = budget.missing
  if (strict && (failures.length > 0 || missing.length > 0)) {
    return {
      ok: false,
      reason: `资源无法内联：${failures[0] || `${missing.length} 个资源缺失`}`,
      missing,
      failures
    }
  }
  const bytes = sanitize.bytesOf(output)
  if (bytes > MAX_OUTPUT_BYTES) {
    return { ok: false, reason: `内联后超过 ${MAX_OUTPUT_BYTES / 1024 / 1024}MB` }
  }
  return {
    ok: true,
    html: output,
    texts: budget.texts,
    stats: {
      assets: assetCount,
      stylesheets: cssCount,
      missing: missing.length,
      sourceBytes: budget.source,
      bytes
    }
  }
}

module.exports = {
  MAX_ASSET_BYTES,
  MAX_SOURCE_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_CSS_DEPTH,
  resolveInside,
  sniffMime,
  bundleHtml,
  inlineCss
}
