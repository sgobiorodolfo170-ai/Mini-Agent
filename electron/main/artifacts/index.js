// Artifact 服务：一份受控的静态 HTML 站点，落在 userData/artifacts/<id>/。
//
// 与画布图片同一取舍：文档只存 id，字节在磁盘上按 id 分目录。
// 所有写入先经 sanitize.inspect；不合法就整份拒绝，不做静默删改。
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const sanitize = require('./sanitize')
const bundle = require('./bundle')
const privacy = require('./privacy')
const exporter = require('./export')
const assets = require('./assets')
const importer = require('./importer')
const renderArtifact = require('./render')

const SCHEMA_VERSION = 1
const MAX_PAGES = 10
const MAX_TITLE = 120
const PAGE_PATH = 'pages/index.html'

const uid = () => crypto.randomUUID()
const nowIso = () => new Date().toISOString()

function safeId(id) {
  const value = String(id || '')
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? value : null
}

function dirFor(root, id) {
  const safe = safeId(id)
  if (!safe) throw new Error('artifact id 无效')
  return path.join(root, safe)
}

function readManifest(root, id) {
  if (!safeId(id)) return null
  const file = path.join(dirFor(root, id), 'manifest.json')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch {
    return null
  }
  if (!manifest || manifest.schemaVersion !== SCHEMA_VERSION) return null
  return manifest
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, content, 'utf8')
  fs.renameSync(temp, file)
}

function summaryOf(manifest) {
  return {
    id: manifest.id,
    title: manifest.title,
    pages: manifest.pages,
    dimensions: manifest.dimensions,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt
  }
}

function createArtifactService({ root, broadcast } = {}) {
  if (!root) throw new Error('artifact 存储目录未配置')

  function pageFile(id) {
    return path.join(dirFor(root, id), PAGE_PATH)
  }

  function create({ title, html, width, height } = {}) {
    const name = String(title || '')
      .trim()
      .slice(0, MAX_TITLE)
    if (!name) return { ok: false, reason: '标题不能为空' }
    const checked = sanitize.inspect(html)
    if (!checked.ok)
      return { ok: false, reason: sanitize.describe(checked.issues), issues: checked.issues }

    const id = uid()
    const stamp = nowIso()
    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      id,
      title: name,
      createdAt: stamp,
      updatedAt: stamp,
      pages: [{ path: PAGE_PATH, name: name }],
      dimensions: {
        width: Math.round(Math.min(4000, Math.max(120, Number(width) || 1280))),
        height: Math.round(Math.min(4000, Math.max(120, Number(height) || 900)))
      }
    }
    fs.mkdirSync(dirFor(root, id), { recursive: true })
    writeAtomic(pageFile(id), String(html))
    writeAtomic(path.join(dirFor(root, id), 'manifest.json'), JSON.stringify(manifest, null, 2))
    if (broadcast) broadcast('artifact:changed', { id, action: 'create' })
    return { ok: true, artifact: summaryOf(manifest) }
  }

  function read(id) {
    const manifest = readManifest(root, id)
    if (!manifest) return { ok: false, reason: '草图不存在' }
    let html
    try {
      html = fs.readFileSync(pageFile(id), 'utf8')
    } catch {
      return { ok: false, reason: '草图内容缺失' }
    }
    return { ok: true, artifact: { ...summaryOf(manifest), html } }
  }

  function list() {
    let names = []
    try {
      names = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      return { ok: true, artifacts: [] }
    }
    const artifacts = []
    for (const name of names) {
      const manifest = readManifest(root, name)
      if (manifest) artifacts.push(summaryOf(manifest))
    }
    artifacts.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    return { ok: true, artifacts }
  }

  /**
   * 整份替换页面内容。`expectedUpdatedAt` 不匹配时返回 stale 而不是覆盖：
   * 两个窗口/Agent 同时改一份草图时，只有先读后写的那个成功。
   */
  function set(id, { html, expectedUpdatedAt, title } = {}) {
    const manifest = readManifest(root, id)
    if (!manifest) return { ok: false, reason: '草图不存在' }
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== manifest.updatedAt) {
      return { ok: false, stale: true, reason: '草图已被修改，请重新读取后再保存' }
    }
    const checked = sanitize.inspect(html)
    if (!checked.ok)
      return { ok: false, reason: sanitize.describe(checked.issues), issues: checked.issues }

    const nextTitle =
      title === undefined ? manifest.title : String(title).trim().slice(0, MAX_TITLE)
    if (!nextTitle) return { ok: false, reason: '标题不能为空' }
    const next = {
      ...manifest,
      title: nextTitle,
      updatedAt: nowIso(),
      pages: manifest.pages.map((page) =>
        page.path === PAGE_PATH ? { ...page, name: nextTitle } : page
      )
    }
    writeAtomic(pageFile(id), String(html))
    writeAtomic(path.join(dirFor(root, id), 'manifest.json'), JSON.stringify(next, null, 2))
    if (broadcast) broadcast('artifact:changed', { id, action: 'update' })
    return { ok: true, artifact: summaryOf(next) }
  }

  function remove(id) {
    const manifest = readManifest(root, id)
    if (!manifest) return { ok: false, reason: '草图不存在' }
    try {
      fs.rmSync(dirFor(root, id), { recursive: true, force: true })
    } catch (error) {
      return { ok: false, reason: String((error && error.message) || error) }
    }
    if (broadcast) broadcast('artifact:changed', { id, action: 'remove' })
    return { ok: true }
  }

  /** 画布渲染用的数据：只给净化过的 HTML 和尺寸。
   *
   * 画布用 `srcdoc` 渲染，相对路径会按主窗口 origin 解析，等于全部失效；所以在
   * 主进程先把资源内联成 data URI。这里用非 strict 模式：缺一个图不应该让整块草图
   * 变空白，保留原引用让浏览器自己失败即可。导出走 `exportHtml`，那里是 strict。
   */
  function render(id) {
    const result = read(id)
    if (!result.ok) return result
    const checked = sanitize.inspect(result.artifact.html)
    if (!checked.ok) return { ok: false, reason: sanitize.describe(checked.issues) }
    const inlined = bundle.bundleHtml({
      dir: dirFor(root, id),
      html: result.artifact.html,
      strict: false
    })
    if (!inlined.ok) return { ok: false, reason: inlined.reason }
    return {
      ok: true,
      payload: {
        id: result.artifact.id,
        title: result.artifact.title,
        html: inlined.html,
        width: result.artifact.dimensions.width,
        height: result.artifact.dimensions.height,
        updatedAt: result.artifact.updatedAt,
        missing: (inlined.stats && inlined.stats.missing) || 0
      }
    }
  }

  /**
   * 导出单文件 HTML。返回 { ok, html, fileName, stats } 或带 privacy 的失败；
   * 写盘由 IPC 层在用户选好路径后调用 `writeHtml`，服务本身不碰系统对话框。
   */
  function exportHtml(id, { allowSensitive = false } = {}) {
    const result = read(id)
    if (!result.ok) return result
    const built = exporter.buildExport({
      dir: dirFor(root, id),
      html: result.artifact.html,
      title: result.artifact.title,
      allowSensitive: allowSensitive === true
    })
    if (!built.ok) return built
    return {
      ok: true,
      artifact: summaryOf(readManifest(root, id)),
      html: built.html,
      fileName: built.fileName,
      stats: built.stats,
      warnings: built.warnings
    }
  }

  function writeHtml(filePath, html) {
    return exporter.writeExport(filePath, html)
  }

  /** 缩略图：离屏渲染 PNG，按 updatedAt 缓存；服务端直接返回 data URL 给界面用。 */
  async function thumbnail(id, { maxWidth } = {}) {
    const result = read(id)
    if (!result.ok) return result
    const dir = dirFor(root, id)
    const rendered = await renderArtifact.thumbnail({
      dir,
      html: result.artifact.html,
      width: result.artifact.dimensions.width,
      height: result.artifact.dimensions.height,
      updatedAt: result.artifact.updatedAt,
      maxWidth
    })
    if (!rendered.ok) return rendered
    return {
      ok: true,
      dataUrl: rendered.dataUrl,
      cached: rendered.cached === true,
      updatedAt: result.artifact.updatedAt
    }
  }

  /**
   * 导出 PNG / PDF。与 HTML 导出同一套准入：净化 + 资源内联（strict）；
   * 位图产物同样要过隐私扫描，否则"把本机路径画进图里"照样漏出去。
   */
  async function exportImage(id, { format = 'png', allowSensitive = false, scale } = {}) {
    const kind = format === 'pdf' ? 'pdf' : 'png'
    const result = read(id)
    if (!result.ok) return result
    const sourceScan = privacy.scan(result.artifact.html, { source: 'index.html' })
    if (!sourceScan.clean && allowSensitive !== true) {
      return {
        ok: false,
        reason: `导出前发现敏感信息：${privacy.describe(sourceScan.issues)}`,
        privacy: sourceScan.issues
      }
    }
    const factor = Number(scale) > 0 ? Number(scale) : kind === 'png' ? 2 : 1
    const rendered = await renderArtifact.renderArtifact({
      dir: dirFor(root, id),
      html: result.artifact.html,
      width: result.artifact.dimensions.width,
      height: result.artifact.dimensions.height,
      outWidth: Math.round(result.artifact.dimensions.width * factor),
      outHeight: Math.round(result.artifact.dimensions.height * factor),
      format: kind
    })
    if (!rendered.ok) return rendered
    return {
      ok: true,
      data: rendered.buffer,
      ext: kind,
      width: rendered.width,
      height: rendered.height,
      mime: kind === 'pdf' ? 'application/pdf' : 'image/png',
      fileName: exporter.fileNameFor(result.artifact.title).replace(/\.html$/, `.${kind}`)
    }
  }

  /** 素材：写进 artifacts/<id>/assets/，返回可直接写进 HTML 的相对路径。 */
  function addAsset(id, payload = {}) {
    const result = read(id)
    if (!result.ok) return result
    return assets.saveAsset({
      dir: dirFor(root, id),
      dataUrl: payload.dataUrl,
      buffer: payload.buffer,
      name: payload.name
    })
  }

  function listAssetsOf(id) {
    const result = read(id)
    if (!result.ok) return result
    return { ok: true, assets: assets.listAssets(dirFor(root, id)) }
  }

  function removeAssetOf(id, name) {
    const result = read(id)
    if (!result.ok) return result
    return assets.removeAsset({ dir: dirFor(root, id), name })
  }

  /**
   * 从项目导入：抓本机 dev server 的页面，静态化后建一份草图。
   * 抓下来仍不合法就整份拒绝——导入不做"二次改写"，否则用户看到的内容与他导入的不是一回事。
   */
  async function importFromUrl({ url, title, width, height } = {}) {
    const captured = await importer.importPage({ url })
    if (!captured.ok) return captured
    const checked = sanitize.inspect(captured.html)
    if (!checked.ok) {
      return {
        ok: false,
        reason: `页面剥离脚本后仍含草图不允许的内容：${sanitize.describe(checked.issues)}`,
        issues: checked.issues
      }
    }
    const created = create({
      title: title || new URL(captured.sourceUrl).hostname,
      html: captured.html,
      width: width || captured.width,
      height: height || captured.height
    })
    if (!created.ok) return created
    return { ...created, sourceUrl: captured.sourceUrl, warnings: captured.warnings }
  }

  return {
    create,
    importFromUrl,
    read,
    list,
    set,
    remove,
    render,
    exportHtml,
    writeHtml,
    thumbnail,
    exportImage,
    addAsset,
    listAssets: listAssetsOf,
    removeAsset: removeAssetOf
  }
}

module.exports = {
  SCHEMA_VERSION,
  MAX_PAGES,
  MAX_TITLE,
  PAGE_PATH,
  createArtifactService,
  readManifest,
  dirFor,
  safeId
}
