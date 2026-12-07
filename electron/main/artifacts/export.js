// 单文件 HTML 导出：read → 净化 → 内联资源 → 隐私扫描 → 成品再净化。
//
// 顺序有讲究：
// 1. 先扫源码，能把问题定位到用户写的行；
// 2. 内联后再扫一次，抓"CSS 里夹带 </style><script>"这种二次注入；
// 3. 隐私扫描在内联之前做（对源码 + 文本型资源），不在 base64 上扫。
const fs = require('node:fs')
const path = require('node:path')
const sanitize = require('./sanitize')
const privacy = require('./privacy')
const bundle = require('./bundle')

const MAX_EXPORT_BYTES = bundle.MAX_OUTPUT_BYTES

/** 文件名：标题里的路径分隔符与控制字符必须去掉，否则会被当成子目录写出目录外。 */
function fileNameFor(title) {
  const cleaned = [...String(title || '草图')]
    // 控制字符在文件名里会让 Windows 直接报错
    .filter((ch) => ch.codePointAt(0) >= 0x20)
    .join('')
  const safe = cleaned
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  return `${safe || '草图'}.html`
}

/**
 * 生成可离线打开的单文件 HTML。
 *
 * @param {object} options
 * @param {string} options.dir  artifact 根目录（root/<id>）
 * @param {string} options.html 页面源码
 * @param {string} [options.title]
 * @param {boolean} [options.allowSensitive] 用户在界面上确认"我知道里面有本机信息/密钥"
 * @returns {{ok:true, html, fileName, stats, warnings}|{ok:false, reason, issues?, privacy?}}
 */
function buildExport({ dir, html, title, allowSensitive = false } = {}) {
  const source = String(html == null ? '' : html)

  const checked = sanitize.inspect(source)
  if (!checked.ok) {
    return { ok: false, reason: sanitize.describe(checked.issues), issues: checked.issues }
  }

  // 源码隐私扫描：定位在用户写的行上，最直观
  const sourceScan = privacy.scan(source, { source: 'index.html' })
  if (!sourceScan.clean && !allowSensitive) {
    return {
      ok: false,
      reason: `导出前发现敏感信息：${privacy.describe(sourceScan.issues)}`,
      privacy: sourceScan.issues
    }
  }

  const inlined = bundle.bundleHtml({ dir, html: source, strict: true })
  if (!inlined.ok) return { ok: false, reason: inlined.reason, missing: inlined.missing }

  // 文本型资源（CSS/SVG）也要扫：本机路径常写在 CSS 注释或 background 里
  const resourceIssues = []
  for (const item of inlined.texts || []) {
    const relative = path.relative(dir, item.source).split(path.sep).join('/')
    const scanned = privacy.scan(item.text, { source: relative || 'index.html' })
    resourceIssues.push(...scanned.issues)
  }
  if (resourceIssues.length > 0 && !allowSensitive) {
    return {
      ok: false,
      reason: `导出前发现敏感信息：${privacy.describe(resourceIssues)}`,
      privacy: resourceIssues.slice(0, privacy.MAX_ISSUES)
    }
  }

  // 成品再检查：内联进来的 CSS 可能带出 `</style><script>` 之类
  const finalCheck = sanitize.inspect(inlined.html, { maxBytes: MAX_EXPORT_BYTES })
  if (!finalCheck.ok) {
    return {
      ok: false,
      reason: `内联后的内容未通过检查：${sanitize.describe(finalCheck.issues)}`,
      issues: finalCheck.issues
    }
  }

  return {
    ok: true,
    html: inlined.html,
    fileName: fileNameFor(title),
    stats: inlined.stats,
    warnings: allowSensitive ? [...sourceScan.issues, ...resourceIssues] : []
  }
}

/**
 * 写盘。目标由调用方（IPC 里的保存对话框）给出；这里只负责"先写临时文件再改名"，
 * 失败不留下半截文件。
 */
function writeExport(filePath, html) {
  const bytes = sanitize.bytesOf(html)
  if (bytes > MAX_EXPORT_BYTES) {
    return { ok: false, reason: `导出件超过 ${MAX_EXPORT_BYTES / 1024 / 1024}MB` }
  }
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temp, html, 'utf8')
    fs.renameSync(temp, filePath)
    return { ok: true, path: filePath, bytes }
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // 清不掉就下次启动时随临时目录回收
    }
    return { ok: false, reason: String((error && error.message) || error) }
  }
}

module.exports = { MAX_EXPORT_BYTES, fileNameFor, buildExport, writeExport }
