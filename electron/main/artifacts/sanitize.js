// Artifact HTML 净化：只放行"静态草图"需要的构造。
//
// 口径（对齐 Onlook 的直接文本编辑边界，但更窄）：
// - 不允许任何脚本：<script>、内联事件属性、javascript:/vbscript: URL（含实体编码）；
// - 不允许可执行容器：iframe/frame/frameset/object/embed/applet，以及可执行的 data: 地址；
// - 不允许外链资源：http(s)://、//host、file: —— 草图必须自包含；
// - 允许 <style> 与 style 属性，但拒绝 expression() 与 url(javascript:)。
//
// 早期实现用逐条正则，属性值不加引号、srcset、@import、form action 与实体编码都能绕过；
// 画布里的 iframe 有 sandbox 兜底，但导出的 .html 会被系统浏览器直接打开，没有兜底。
// 所以这里改成"标签 + 属性"扫描：先把文档切成标签，再逐个属性按同一套 URL 口径判定。
//
// 返回 { ok, issues }：issues 是给人看的具体问题，不是笼统的"不合法"。
const MAX_HTML_BYTES = 2 * 1024 * 1024
const MAX_ISSUES = 8

// 会执行脚本或加载可执行文档的容器：静态草图不需要，整类拒绝。
const EMBEDDED_TAGS = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'applet'])
// 这些属性承载的是"要去获取的东西"，必须逐个按 URL 口径检查。
const URL_ATTRS = new Set([
  'href',
  'src',
  'poster',
  'action',
  'formaction',
  'xlink:href',
  'data',
  'background',
  'cite'
])
const DATA_IMAGE = /^image\/(?:png|jpe?g|gif|webp|svg\+xml)$/
const DATA_FONT = /^font\/(?:woff2?|ttf|otf)$/

const URL_RE = /url\(\s*(["']?)([^)]*?)\1\s*\)/gi
const IMPORT_RE = /@import\s+(?:url\(\s*(["']?)([^)]*?)\1\s*\)|(["'])([^"']*?)\3)([^;]*)/gi
const EXPRESSION_RE = /expression\s*\(/i

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  colon: ':',
  tab: '\t',
  newline: '\n',
  sol: '/',
  period: '.',
  semi: ';'
}

function bytesOf(text) {
  return Buffer.byteLength(String(text == null ? '' : text), 'utf8')
}

function lineOf(text, index) {
  return String(text).slice(0, Math.max(0, index)).split('\n').length
}

/** 解码常见实体：`jav&#x61;script:` 这类写法在浏览器里等价于 `javascript:`。 */
function decodeEntities(text) {
  return String(text == null ? '' : text).replace(
    /&(#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);?/gi,
    (all, body) => {
      if (body[0] === '#') {
        const hex = body[1] === 'x' || body[1] === 'X'
        const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return all
        try {
          return String.fromCodePoint(code)
        } catch {
          return all
        }
      }
      const named = NAMED_ENTITIES[body.toLowerCase()]
      return named === undefined ? all : named
    }
  )
}

/**
 * 把 URL 归到一个稳定的类别里。浏览器会忽略 URL 里的空白与控制字符，
 * 所以判定前先去掉它们，否则 `java\nscript:` 会被当成相对路径放过。
 */
function classifyUrl(raw) {
  const original = String(raw == null ? '' : raw)
  // 浏览器解析 URL 时会忽略空白与控制字符，判定前先去掉，否则 `java\nscript:` 会被当成相对路径
  const compact = [...decodeEntities(original)]
    .filter((ch) => {
      const code = ch.codePointAt(0)
      return code > 0x20 && code !== 0x7f
    })
    .join('')
  if (compact === '') return { kind: 'empty' }
  if (compact.startsWith('#')) return { kind: 'fragment' }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)
  if (scheme) {
    const name = scheme[1].toLowerCase()
    if (name === 'http' || name === 'https') return { kind: 'external', scheme: name }
    if (name === 'file') return { kind: 'file', scheme: name }
    if (name === 'javascript' || name === 'vbscript') return { kind: 'javascript', scheme: name }
    if (name === 'data') {
      const mime = /^data:([a-z0-9.+/-]+)/i.exec(compact)
      const type = mime ? mime[1].toLowerCase() : ''
      if (DATA_IMAGE.test(type) || DATA_FONT.test(type)) return { kind: 'data', mime: type }
      return { kind: 'active-data', mime: type }
    }
    return { kind: 'scheme', scheme: name }
  }
  if (compact.startsWith('//')) return { kind: 'external' }
  return { kind: 'relative' }
}

/**
 * 把 HTML 切成标签序列（含属性位置）。不追求完整 DOM，只覆盖检查与内联需要的部分：
 * 注释/CDATA/doctype 跳过，引号内的 `>` 不算标签结束，`<script>`/`<style>` 的内容单独取。
 */
function scanTags(text) {
  const source = String(text == null ? '' : text)
  const length = source.length
  const tags = []
  let i = 0
  while (i < length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) break
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      i = end < 0 ? length : end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9)
      i = end < 0 ? length : end + 3
      continue
    }
    const next = source[lt + 1]
    if (next === undefined) break
    if (next === '!' || next === '?') {
      const end = source.indexOf('>', lt + 2)
      i = end < 0 ? length : end + 1
      continue
    }
    const closing = next === '/'
    const nameStart = closing ? lt + 2 : lt + 1
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9:_-]*/.exec(source.slice(nameStart, nameStart + 64))
    if (!nameMatch) {
      i = lt + 1
      continue
    }
    const name = nameMatch[0].toLowerCase()
    let cursor = nameStart + nameMatch[0].length
    const attrs = []
    let closed = false
    while (cursor < length) {
      while (cursor < length && /\s/.test(source[cursor])) cursor += 1
      if (cursor >= length) break
      if (source[cursor] === '>') {
        cursor += 1
        closed = true
        break
      }
      if (source[cursor] === '/' && source[cursor + 1] === '>') {
        cursor += 2
        closed = true
        break
      }
      const nameBegin = cursor
      while (cursor < length && !/[\s=/>]/.test(source[cursor])) cursor += 1
      const attrName = source.slice(nameBegin, cursor)
      if (!attrName) {
        cursor += 1
        continue
      }
      while (cursor < length && /\s/.test(source[cursor])) cursor += 1
      let value = null
      let valueStart = cursor
      let valueEnd = cursor
      let quote = ''
      if (source[cursor] === '=') {
        cursor += 1
        while (cursor < length && /\s/.test(source[cursor])) cursor += 1
        if (source[cursor] === '"' || source[cursor] === "'") {
          quote = source[cursor]
          cursor += 1
          valueStart = cursor
          const end = source.indexOf(quote, cursor)
          valueEnd = end < 0 ? length : end
          value = source.slice(valueStart, valueEnd)
          cursor = end < 0 ? length : end + 1
        } else {
          valueStart = cursor
          while (cursor < length && !/[\s>]/.test(source[cursor])) cursor += 1
          valueEnd = cursor
          value = source.slice(valueStart, valueEnd)
        }
      }
      attrs.push({
        name: attrName.toLowerCase(),
        value,
        quote,
        valueStart,
        valueEnd,
        index: nameBegin
      })
    }
    const tag = { name, closing, attrs, start: lt, end: cursor, closed }
    tags.push(tag)
    if (name === 'script' && !closing) {
      const close = /<\/\s*script\s*>/i.exec(source.slice(cursor))
      i = close ? cursor + close.index + close[0].length : length
      continue
    }
    if (name === 'style' && !closing) {
      const close = /<\/\s*style\s*>/i.exec(source.slice(cursor))
      tag.innerStart = cursor
      tag.innerEnd = close ? cursor + close.index : length
      tag.inner = source.slice(tag.innerStart, tag.innerEnd)
      i = close ? tag.innerEnd + close[0].length : length
      continue
    }
    i = closed ? cursor : lt + 1
  }
  return tags
}

function pushIssue(issues, rule, text, index, sample) {
  if (issues.length >= MAX_ISSUES) return
  issues.push({
    rule,
    line: lineOf(text, index),
    sample: String(sample == null ? '' : sample)
      .replace(/\s+/g, ' ')
      .slice(0, 80)
  })
}

/** `context` 只影响问题标签：CSS 里的外链与 javascript: 单独归类，便于界面说清位置。 */
function inspectUrlValue(raw, text, index, issues, context = 'attr') {
  const info = classifyUrl(raw)
  const css = context === 'css'
  if (info.kind === 'external')
    pushIssue(issues, css ? 'external-css-url' : 'external-resource', text, index, raw)
  else if (info.kind === 'file') pushIssue(issues, 'file-url', text, index, raw)
  else if (info.kind === 'javascript')
    pushIssue(issues, css ? 'css-javascript-url' : 'javascript-url', text, index, raw)
  else if (info.kind === 'active-data') pushIssue(issues, 'active-data-url', text, index, raw)
  else if (info.kind === 'scheme') pushIssue(issues, 'disallowed-scheme', text, index, raw)
}

/** srcset 是"URL + 描述符"的逗号列表，每个候选都要单独判定。
 *
 * 注意 data URI 内部带逗号（base64 前的那一个），按逗号硬切会把它拆成两个候选；
 * 所以 data: 开头的 URL 一直读到空白为止，其余 URL 读到逗号或空白为止。 */
function parseSrcset(value) {
  const text = String(value == null ? '' : value)
  const out = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && (text[i] === ',' || /\s/.test(text[i]))) i += 1
    if (i >= text.length) break
    const start = i
    if (text.startsWith('data:', i)) {
      while (i < text.length && !/\s/.test(text[i])) i += 1
    } else {
      while (i < text.length && !/[\s,]/.test(text[i])) i += 1
    }
    const url = text.slice(start, i)
    const descStart = i
    while (i < text.length && text[i] !== ',') i += 1
    const descriptor = text.slice(descStart, i).trim()
    out.push({ url, descriptor })
    if (text[i] === ',') i += 1
  }
  return out
}

function inspectSrcset(value, text, index, issues) {
  for (const candidate of parseSrcset(value)) {
    if (!candidate.url) continue
    inspectUrlValue(candidate.url, text, index, issues)
    if (issues.length >= MAX_ISSUES) return
  }
}

function inspectCss(css, text, offset, issues) {
  const source = String(css || '')
  const expression = EXPRESSION_RE.exec(source)
  if (expression)
    pushIssue(issues, 'css-expression', text, offset + expression.index, 'expression()')
  URL_RE.lastIndex = 0
  let match
  while ((match = URL_RE.exec(source)) !== null) {
    // CSS 里的 javascript: 单独归类，与 <a href> 的问题文本分开
    inspectUrlValue(match[2], text, offset + match.index, issues, 'css')
    if (issues.length >= MAX_ISSUES) return
  }
  IMPORT_RE.lastIndex = 0
  while ((match = IMPORT_RE.exec(source)) !== null) {
    inspectUrlValue(match[2] || match[4], text, offset + match.index, issues, 'css')
    if (issues.length >= MAX_ISSUES) return
  }
}

function hasMetaRefresh(tag) {
  const attr = tag.attrs.find((item) => item.name === 'http-equiv')
  if (!attr || attr.value == null) return false
  return decodeEntities(attr.value).trim().toLowerCase() === 'refresh'
}

/**
 * 检查并返回问题清单。`ok: false` 表示整份拒绝（不做"删掉危险部分后勉强渲染"，
 * 因为静默修改会让用户以为写进去的是他给的内容）。
 */
function inspect(html, options = {}) {
  const text = String(html == null ? '' : html)
  const issues = []
  if (text.trim() === '') return { ok: false, issues: [{ rule: 'empty', line: 1, sample: '' }] }
  const size = bytesOf(text)
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_HTML_BYTES
  if (size > maxBytes) {
    return {
      ok: false,
      issues: [{ rule: 'too-large', line: 1, sample: `${Math.round(size / 1024)}KB` }]
    }
  }

  for (const tag of scanTags(text)) {
    if (tag.closing) continue
    if (tag.name === 'script') pushIssue(issues, 'script-tag', text, tag.start, '<script>')
    else if (EMBEDDED_TAGS.has(tag.name))
      pushIssue(issues, 'embedded-object', text, tag.start, `<${tag.name}>`)
    else if (tag.name === 'base') pushIssue(issues, 'base-tag', text, tag.start, '<base>')
    else if (tag.name === 'meta' && hasMetaRefresh(tag))
      pushIssue(issues, 'meta-refresh', text, tag.start, 'meta refresh')

    for (const attr of tag.attrs) {
      if (/^on[a-z]+$/.test(attr.name)) {
        pushIssue(issues, 'inline-event', text, attr.index, `${attr.name}=`)
      }
      if (attr.value == null) continue
      if (attr.name === 'srcset') inspectSrcset(attr.value, text, attr.valueStart, issues)
      else if (URL_ATTRS.has(attr.name)) {
        inspectUrlValue(attr.value, text, attr.valueStart, issues)
      } else if (attr.name === 'style') {
        inspectCss(attr.value, text, attr.valueStart, issues)
      }
      if (issues.length >= MAX_ISSUES) break
    }
    if (tag.name === 'style' && tag.inner) {
      inspectCss(tag.inner, text, tag.innerStart, issues)
    }
    if (issues.length >= MAX_ISSUES) break
  }
  return { ok: issues.length === 0, issues }
}

const RULE_TEXT = {
  empty: '内容为空',
  'too-large': `文件超过 ${MAX_HTML_BYTES / 1024 / 1024}MB`,
  'script-tag': '包含 <script>，草图不允许执行脚本',
  'inline-event': '包含内联事件属性（如 onclick）',
  'javascript-url': '包含 javascript: 链接',
  'external-resource': '引用了外部网络资源，草图必须自包含',
  'external-css-url': 'CSS 中引用了外部网络资源',
  'file-url': '引用了本机文件路径',
  'css-expression': 'CSS 使用了 expression()',
  'css-javascript-url': 'CSS 中包含 javascript: URL',
  'meta-refresh': '包含 meta refresh 跳转',
  'embedded-object': '包含 iframe / object / embed 等可执行容器',
  'base-tag': '包含 <base>，会改写所有相对地址',
  'active-data-url': '包含可执行的 data: 地址（只允许图片与字体）',
  'disallowed-scheme': '使用了不允许的 URL 协议'
}

function describe(issues) {
  const seen = new Set()
  const lines = []
  for (const issue of issues) {
    const key = `${issue.rule}:${issue.line}`
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(`第 ${issue.line} 行：${RULE_TEXT[issue.rule] || issue.rule}`)
    if (lines.length >= 4) break
  }
  return lines.join('；')
}

module.exports = {
  MAX_HTML_BYTES,
  MAX_ISSUES,
  RULE_TEXT,
  inspect,
  describe,
  bytesOf,
  decodeEntities,
  classifyUrl,
  scanTags,
  parseSrcset
}
