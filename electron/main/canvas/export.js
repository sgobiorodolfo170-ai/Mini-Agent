// 画布导出（PNG / PDF）：把当前页渲染成一张排版好的版面，再交给离屏窗口截图/打印。
// 不用「截整个画布视口」，因为视口可能只露出一部分；导出要的是完整页面。
const { app, BrowserWindow, nativeImage } = require('electron')

const PADDING = 64
const MAX_SIDE = 8000
const BACKGROUND = '#ffffff'
// 单张导出结束至此仍无新任务就释放离屏窗口：复用是为了批量导出时少开窗口，
// 不是为了常驻一个几十 MB 的隐藏渲染器。
const WINDOW_IDLE_MS = 30000

// 离屏渲染器是单例：同一时刻只允许一个导出占用窗口（截图依赖滚动位置，
// 并发会互相把画面滚到别处）。批量导出由这里自然串行化，调用方不需要自己排队。
let sharedWindow = null
let idleTimer = null
let renderQueue = Promise.resolve()

function destroySharedWindow() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  const win = sharedWindow
  sharedWindow = null
  if (win && !win.isDestroyed()) {
    try {
      win.destroy()
    } catch {
      // 窗口可能已在关闭流程里，忽略即可
    }
  }
}

function scheduleWindowDispose() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(destroySharedWindow, WINDOW_IDLE_MS)
  // 不让一个隐藏窗口的回收定时器拖住进程退出（单测/打包脚本尤其明显）
  if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref()
}

function ensureWindow(width, height) {
  const w = Math.max(1, Math.min(width, MAX_SIDE))
  const h = Math.max(1, Math.min(height, MAX_SIDE))
  if (sharedWindow && !sharedWindow.isDestroyed()) {
    // 复用同一窗口：改尺寸而不是新建。loadURL 会重置页面与滚动位置。
    sharedWindow.setContentSize(w, h)
    return sharedWindow
  }
  sharedWindow = new BrowserWindow({
    show: false,
    width: w,
    height: h,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  const created = sharedWindow
  created.once('closed', () => {
    if (sharedWindow === created) sharedWindow = null
  })
  return created
}

// 队列保证「一次完整渲染」独占窗口：loadURL → 等待绘制 → 截图/打印 → 释放。
// 前一个任务失败也要继续跑后一个，所以 queue 吞掉错误、只把结果交给对应调用方。
function enqueueRender(task) {
  const run = renderQueue.then(task, task)
  renderQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

// 模块加载时注册一次退出清理；单测里 electron 可能是空壳，做能力判断。
if (app && typeof app.on === 'function') app.on('will-quit', destroySharedWindow)

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 计算当前页所有可见节点的包围盒（分区也算，它定义了底板范围）。 */
function contentBox(nodes) {
  const usable = nodes.filter((node) => node.width > 0 && node.height > 0)
  if (usable.length === 0) return { x: 0, y: 0, width: 1, height: 1 }
  const left = Math.min(...usable.map((node) => node.x))
  const top = Math.min(...usable.map((node) => node.y))
  const right = Math.max(...usable.map((node) => node.x + node.width))
  const bottom = Math.max(...usable.map((node) => node.y + node.height))
  return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) }
}

// 版面样式：单页与多页共用同一份，避免两处慢慢漂移。
const LAYOUT_CSS = `
  .section{position:absolute;border:2px dashed #cbd5e1;border-radius:12px;background:rgba(241,245,249,.5)}
  .section span{position:absolute;top:-11px;left:10px;padding:1px 6px;background:${BACKGROUND};font-size:12px;color:#64748b;border:1px solid #e2e8f0;border-radius:6px}
  .frame{position:absolute;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;background:${BACKGROUND}}
  .frame .label{padding:5px 8px;font-size:11px;color:#475569;background:#f8fafc;border-bottom:1px solid #e2e8f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .frame img{display:block;width:100%;height:calc(100% - 26px);object-fit:cover;object-position:top}
  .frame .missing{display:grid;place-items:center;height:calc(100% - 26px);font-size:12px;color:#94a3b8}
  .text{position:absolute;white-space:pre-wrap;overflow:hidden;color:#0f172a;line-height:1.35}
  .image{position:absolute;border-radius:8px;overflow:hidden;background:#f1f5f9}
  .image img{display:block;width:100%;height:100%;object-fit:contain}
`

/**
 * 生成版面的「内容片段」与整体尺寸。
 * `pictures` 是 nodeId → dataUrl 的帧快照；缺图的帧画成占位框，而不是留空白——
 * 导出件里应能看出"这里有一个帧但没截到"。
 */
function buildLayout({ nodes, box, pictures = {}, scale }) {
  const width = Math.round((box.width + PADDING * 2) * scale)
  const height = Math.round((box.height + PADDING * 2) * scale)
  const parts = []
  // 分区先画（它们是底板）
  for (const node of nodes.filter((item) => item.kind === 'section')) {
    const left = (node.x - box.x + PADDING) * scale
    const top = (node.y - box.y + PADDING) * scale
    parts.push(
      `<div class="section" style="left:${left}px;top:${top}px;width:${node.width * scale}px;height:${node.height * scale}px">` +
        `<span>${esc(node.name)}</span></div>`
    )
  }
  for (const node of nodes.filter((item) => item.kind !== 'section')) {
    const left = (node.x - box.x + PADDING) * scale
    const top = (node.y - box.y + PADDING) * scale
    const w = node.width * scale
    const h = node.height * scale
    if (node.kind === 'browser') {
      const picture = pictures[node.id]
      parts.push(
        `<div class="frame" style="left:${left}px;top:${top}px;width:${w}px;height:${h}px">` +
          `<div class="label">${esc(node.name)}</div>` +
          (picture ? `<img src="${picture}" alt="">` : '<div class="missing">未截取到画面</div>') +
          '</div>'
      )
    } else if (node.kind === 'text') {
      const sizes = { small: 16, medium: 28, large: 48 }
      const fontSize = (sizes[node.content.size] || 28) * scale
      parts.push(
        `<div class="text" style="left:${left}px;top:${top}px;width:${w}px;height:${h}px;font-size:${fontSize}px">${esc(node.content.text)}</div>`
      )
    } else if (node.kind === 'image') {
      const picture = pictures[node.id]
      parts.push(
        `<div class="image" style="left:${left}px;top:${top}px;width:${w}px;height:${h}px">` +
          (picture ? `<img src="${picture}" alt="${esc(node.content.alt || node.name)}">` : '') +
          '</div>'
      )
    }
  }
  return { width, height, body: parts.join('') }
}

/** 单页版面 HTML：包一层 body 尺寸，交给截图/打印。 */
function buildHtml({ nodes, box, pictures, scale }) {
  const layout = buildLayout({ nodes, box, pictures, scale })
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{width:${layout.width}px;height:${layout.height}px;background:${BACKGROUND};font-family:system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
  ${LAYOUT_CSS}
  </style></head><body>${layout.body}</body></html>`
}

/**
 * 多页 PDF：每个画布页一页；单页超过 `maxPageHeight` 时按高度续页。
 *
 * 为什么不是"一个长页面交给 printToPDF 自动分页"：切点由浏览器决定，会把节点从中间
 * 切开，页边距也不可控。这里显式算每一页画哪一段，切点落在我们手里。
 */
async function exportPdfPages({
  doc,
  pageIds,
  pictures = {},
  maxPageHeight = 2400,
  scale = 1
} = {}) {
  const pages = doc.pages || {}
  const ordered = (Array.isArray(pageIds) && pageIds.length ? pageIds : Object.keys(pages))
    .filter((id) => pages[id])
    .sort((a, b) => (pages[a].order || 0) - (pages[b].order || 0))
  if (ordered.length === 0) return { ok: false, reason: '没有可导出的页面' }

  const sheets = []
  for (const pageId of ordered) {
    const nodes = Object.values(doc.nodes)
      .filter((node) => node.pageId === pageId)
      .sort((a, b) => a.order - b.order)
    if (nodes.length === 0) continue
    const box = contentBox(nodes)
    const pageWidth = Math.round((box.width + PADDING * 2) * scale)
    const pageHeight = Math.round((box.height + PADDING * 2) * scale)
    if (pageWidth > MAX_SIDE) {
      return {
        ok: false,
        reason: `页面「${pages[pageId].name}」过宽（${pageWidth}px），请缩小画布范围`
      }
    }
    const limit = Math.max(400, Math.round(maxPageHeight))
    const slices = Math.max(1, Math.ceil(pageHeight / limit))
    for (let index = 0; index < slices; index += 1) {
      const height = Math.min(limit, pageHeight - index * limit)
      sheets.push({
        pageId,
        pageName: pages[pageId].name,
        index,
        total: slices,
        nodes,
        box,
        // 这一段在整页版面里的竖向起点（渲染时把它挪上去）
        offsetY: index * limit,
        width: pageWidth,
        height
      })
    }
  }
  if (sheets.length === 0) return { ok: false, reason: '所有页面都没有内容' }

  const html = buildMultiPageHtml({ sheets, pictures, scale })
  const width = Math.max(...sheets.map((sheet) => sheet.width))
  const height = Math.max(...sheets.map((sheet) => sheet.height))
  // 纸张高度取 1.3 倍：实测 printToPDF 的可用高度明显小于 pageSize（200px 的内容
  // 需要约 260px 的纸张才不溢出），1.3 倍能保证"一张 sheet 恰好一页"；
  // 同时两张 sheet 仍装不进一页（2×sheet > 1.3×sheet），页数严格等于 sheet 数。
  const pageSize = {
    width: (width + 4) / 96,
    height: (Math.ceil(height * 1.3) + 4) / 96
  }
  const result = await render({
    html,
    width,
    // 窗口高度用"所有 sheet 相加"：不这样设，离屏窗口只按一页渲染，
    // 打印时后面的 sheet 会被裁掉或触发额外分页。
    height: Math.min(
      MAX_SIDE,
      sheets.reduce((sum, sheet) => sum + sheet.height, 0)
    ),
    format: 'pdf',
    pageSize
  })
  if (!result.ok) return result
  return {
    ok: true,
    data: result.buffer,
    ext: 'pdf',
    format: 'pdf',
    mime: 'application/pdf',
    pages: sheets.length,
    width,
    height
  }
}

/**
 * 多页版面：每张 sheet 是一个裁剪窗口（`overflow:hidden`），里面放整页版面并按
 * `offsetY` 上移。这样"切页"只是改一个位移，不需要为每页重算节点坐标。
 */
function buildMultiPageHtml({ sheets, pictures, scale }) {
  const blocks = sheets.map((sheet, index) => {
    const layout = buildLayout({
      nodes: sheet.nodes,
      box: sheet.box,
      pictures,
      scale,
      // 整页高度：sheet 内容按这个尺寸画，再由外层裁剪
      fullHeight: Math.round((sheet.box.height + PADDING * 2) * scale)
    })
    return (
      // 高度减 1：给浏览器取整留余量，避免"刚好一页高"被算成两页
      `<section class="sheet" style="width:${sheet.width}px;height:${Math.max(1, sheet.height - 1)}px">` +
      `<div class="stage" style="top:${-sheet.offsetY}px;width:${sheet.width}px;height:${layout.height}px">` +
      layout.body +
      '</div>' +
      `<div class="sheet-label">${esc(sheet.pageName)}` +
      (sheet.total > 1 ? ` · ${sheet.index + 1}/${sheet.total}` : '') +
      '</div></section>' +
      (index < sheets.length - 1 ? '<div class="page-break"></div>' : '')
    )
  })
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:${BACKGROUND};font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
  .sheet{position:relative;overflow:hidden;background:${BACKGROUND};break-inside:avoid}
  .stage{position:absolute;left:0}
  .sheet-label{position:absolute;top:6px;right:10px;font-size:11px;color:#94a3b8;z-index:2}
  .page-break{break-after:page;height:0}
  ${LAYOUT_CSS}
  </style></head><body>${blocks.join('')}</body></html>`
}

/**
 * 渲染并取图。窗口会被屏幕尺寸夹住（Electron 不允许离屏窗口大于可用工作区），
 * 所以超过视口的版面用 `capturePage(rect)` 分块截取再纵向拼接，避免右侧被裁掉。
 */
async function renderNow({ html, width, height, format, pageSize }) {
  // 进入渲染就取消空闲回收：长页面可能超过 30s，不能让上一轮的定时器把窗口拆掉。
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  const win = ensureWindow(width, height)
  let broken = false
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    // 等一帧，确保图片解码完成
    await new Promise((resolve) => setTimeout(resolve, 250))

    if (format === 'pdf') {
      // printToPDF 按 CSS 尺寸分页，不受窗口大小限制
      return {
        ok: true,
        buffer: await win.webContents.printToPDF({
          printBackground: true,
          pageSize: pageSize || { width: width / 96, height: height / 96 },
          margins: { marginType: 'none' }
        })
      }
    }

    const viewport = win.getContentSize()
    const pageWidth = Math.min(width, viewport[0])
    const pageHeight = Math.min(height, viewport[1])
    if (width <= pageWidth && height <= pageHeight) {
      const image = await win.webContents.capturePage()
      if (image.isEmpty()) return { ok: false, reason: '导出画面为空' }
      return { ok: true, buffer: image.toPNG() }
    }

    // 分块：先按窗口可视区竖向滚动截取，横向不足时再滚动横轴
    const chunks = []
    for (let y = 0; y < height; y += pageHeight) {
      for (let x = 0; x < width; x += pageWidth) {
        await win.webContents.executeJavaScript(`window.scrollTo(${x}, ${y}); null`)
        // 滚动后要等合成一帧，否则截到的是上一块
        await new Promise((resolve) => setTimeout(resolve, 60))
        const image = await win.webContents.capturePage({
          x: 0,
          y: 0,
          width: Math.min(pageWidth, width - x),
          height: Math.min(pageHeight, height - y)
        })
        if (image.isEmpty()) return { ok: false, reason: '导出画面为空' }
        chunks.push({ x, y, image })
      }
    }
    return { ok: true, chunks }
  } catch (error) {
    // 渲染中途失败（页面崩溃/导航被拒）后窗口状态不可信，直接丢弃，下次重建。
    broken = true
    throw error
  } finally {
    if (broken) destroySharedWindow()
    else scheduleWindowDispose()
  }
}

// 对外入口：并发调用会排队，共用同一个离屏窗口（见上方 renderQueue）。
function render(options) {
  return enqueueRender(() => renderNow(options))
}

async function exportPage({ doc, pageId, pictures = {}, format = 'png', scale }) {
  const nodes = Object.values(doc.nodes)
    .filter((node) => (pageId ? node.pageId === pageId : true))
    .sort((a, b) => a.order - b.order)
  if (nodes.length === 0) return { ok: false, reason: '当前页没有内容' }
  const box = contentBox(nodes)
  const factor = scale || (format === 'png' ? 2 : 1)
  const width = Math.round((box.width + PADDING * 2) * factor)
  const height = Math.round((box.height + PADDING * 2) * factor)
  if (width > MAX_SIDE || height > MAX_SIDE) {
    return { ok: false, reason: `导出尺寸过大（${width}×${height}），请缩小画布范围` }
  }
  const html = buildHtml({ nodes, box, pictures, scale: factor })
  // 纸张高度留 1.3 倍余量：printToPDF 的可用高度小于 pageSize，
  // 按"内容多高就设多高"会把单页切成两页（实测：200px 内容需要约 260px 纸张）。
  const pageSize =
    format === 'pdf'
      ? { width: (width + 4) / 96, height: (Math.ceil(height * 1.3) + 4) / 96 }
      : undefined
  const result = await render({ html, width, height, format, pageSize })
  if (!result.ok) return result
  let data = result.buffer
  if (result.chunks) {
    // 拼接：按块在整图里的位置逐像素写回，保留原始尺寸
    const canvas = Buffer.alloc(width * height * 4)
    for (const chunk of result.chunks) {
      const bitmap = chunk.image.toBitmap()
      const size = chunk.image.getSize()
      for (let row = 0; row < size.height; row += 1) {
        const src = row * size.width * 4
        const dst = ((chunk.y + row) * width + chunk.x) * 4
        bitmap.copy(canvas, dst, src, src + size.width * 4)
      }
    }
    data = nativeImage.createFromBitmap(canvas, { width, height }).toPNG()
  }
  const ext = format === 'pdf' ? 'pdf' : 'png'
  return {
    ok: true,
    data,
    ext,
    width,
    height,
    format,
    mime: format === 'pdf' ? 'application/pdf' : 'image/png'
  }
}

module.exports = {
  PADDING,
  MAX_SIDE,
  LAYOUT_CSS,
  contentBox,
  buildLayout,
  buildHtml,
  buildMultiPageHtml,
  render,
  dispose: destroySharedWindow,
  exportPage,
  exportPdfPages
}
