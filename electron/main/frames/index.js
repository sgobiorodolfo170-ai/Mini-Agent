// 画布帧运行时（Onlook 引入方案 P3 / 决策 D2：WebContentsView）。
// 每个画布帧节点挂一个原生视图；视图按「未缩放尺寸 × 画布缩放」定位，并同步 zoomFactor，
// 使页面按自身布局渲染后整体缩放，而不是随视口变化重排。
const { WebContentsView, session, shell } = require('electron')
const inspector = require('../browser/element-inspector')

const PARTITION = 'persist:miniagent-canvas'
const MAX_FRAMES = 12
const ZOOM_MIN = 0.25
const ZOOM_MAX = 2
/** 离开可视区后仍保留视图的时长：平移/切页回来时滚动位置与页面状态还在。 */
const KEEP_ALIVE_MS = 5 * 60 * 1000
/** 视图总数上限；超过时优先回收最久未见的离屏视图。 */
const MAX_LIVE_VIEWS = 16

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'

// 只放行 http(s) 与空白页；其余协议（file:、javascript: 等）一律拒绝。
function allowedUrl(raw) {
  const value = String(raw || '').trim()
  if (value === '' || value === 'about:blank') return 'about:blank'
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

function clampZoom(value) {
  const zoom = Number(value)
  if (!Number.isFinite(zoom) || zoom <= 0) return 1
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))
}

function normalizeRect(rect, zoom) {
  const z = clampZoom(zoom)
  const width = Math.max(1, Math.round(Number(rect && rect.width) || 0))
  const height = Math.max(1, Math.round(Number(rect && rect.height) || 0))
  return {
    bounds: {
      x: Math.round(Number(rect && rect.x) || 0),
      y: Math.round(Number(rect && rect.y) || 0),
      width: Math.max(1, Math.round(width * z)),
      height: Math.max(1, Math.round(height * z))
    },
    zoom: z
  }
}

function defaultCreateView(options) {
  return new WebContentsView(options)
}

/**
 * `createView` 只为测试注入：生产路径永远用真的 WebContentsView。
 * 把它做成参数而不是模块级开关，避免"测试忘记关开关"影响运行时。
 */
function createFrameService({ windowFor, broadcast, createView } = {}) {
  const makeView = typeof createView === 'function' ? createView : defaultCreateView
  /** key = `${projectId}\u0000${nodeId}` */
  const frames = new Map()
  let activeProject = null

  function partitionSession() {
    const target = session.fromPartition(PARTITION)
    // 分区级权限全拒：预览页面不需要摄像头、麦克风、通知、地理位置。
    target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    target.setPermissionCheckHandler(() => false)
    return target
  }

  let policiesInstalled = false

  function ensurePolicies() {
    if (policiesInstalled) return
    partitionSession()
    policiesInstalled = true
  }

  function hostWindow() {
    const win = windowFor()
    if (!win || win.isDestroyed()) throw new Error('主窗口不可用')
    return win
  }

  function watch(entry) {
    const contents = entry.view.webContents
    const send = (type, extra = {}) => {
      if (!broadcast) return
      broadcast('canvas:frame-event', {
        projectId: entry.projectId,
        nodeId: entry.nodeId,
        type,
        url: contents.isDestroyed() ? entry.url : contents.getURL() || entry.url,
        ...extra
      })
    }

    contents.on('did-start-loading', () => send('loading'))
    contents.on('did-finish-load', () => {
      entry.loaded = true
      send('loaded', { title: contents.getTitle() })
    })
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      // -3 = ERR_ABORTED：页面自己发起的跳转会触发它，不是真的失败
      if (!isMainFrame || code === -3) return
      entry.loaded = false
      send('failed', { code, description })
    })
    contents.on('did-navigate', (_event, url) => {
      entry.url = url
      send('navigated', { url })
    })
    contents.on('did-navigate-in-page', (_event, url) => {
      entry.url = url
      send('navigated', { url })
    })
    contents.on('page-title-updated', (_event, title) => send('title', { title }))
    contents.on('render-process-gone', (_event, details) => {
      entry.loaded = false
      send('crashed', { reason: String(details && details.reason) })
    })

    // 预览页面里的 target=_blank 交给系统浏览器；不在帧里新开窗口。
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) void shell.openExternal(url).catch(() => {})
      return { action: 'deny' }
    })

    // 帧只允许停留在 http(s)：避免预览页被导航到 file: 读本机文件。
    const blockNonWeb = (event, url) => {
      if (!/^https?:/i.test(String(url || '')) && url !== 'about:blank') event.preventDefault()
    }
    contents.on('will-navigate', blockNonWeb)
    contents.on('will-redirect', blockNonWeb)
  }

  function create(projectId, nodeId, url) {
    ensurePolicies()
    const win = hostWindow()
    const view = makeView({
      webPreferences: {
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        spellcheck: false,
        partition: PARTITION
      }
    })
    const contents = view.webContents
    contents.setUserAgent(USER_AGENT)
    view.setBackgroundColor('#ffffff')
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    view.setVisible(false)
    win.contentView.addChildView(view)
    const entry = {
      key: `${projectId}\u0000${nodeId}`,
      projectId,
      nodeId,
      view,
      url,
      loaded: false,
      visible: false,
      rect: null,
      zoom: 1,
      lastSeen: Date.now()
    }
    frames.set(entry.key, entry)
    watch(entry)
    if (url && url !== 'about:blank') void contents.loadURL(url).catch(() => {})
    return entry
  }

  function destroy(entry) {
    frames.delete(entry.key)
    try {
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
    } catch {
      // 已经销毁
    }
    try {
      hostWindow().contentView.removeChildView(entry.view)
    } catch {
      // 窗口或视图已经不在
    }
  }

  function apply(entry, rect, zoom, visible) {
    const normalized = normalizeRect(rect, zoom)
    entry.rect = normalized.bounds
    entry.zoom = normalized.zoom
    entry.view.setBounds(normalized.bounds)
    if (Math.abs(entry.view.webContents.getZoomFactor() - normalized.zoom) > 0.001) {
      entry.view.webContents.setZoomFactor(normalized.zoom)
    }
    if (entry.visible !== visible) {
      entry.view.setVisible(visible)
      entry.visible = visible
    }
  }

  function sync({ projectId, frames: list, visible = true, release = false } = {}) {
    const id = String(projectId || '')
    if (!id) return { ok: false, reason: '缺少项目 id' }
    if (release) {
      for (const entry of [...frames.values()]) destroy(entry)
      activeProject = null
      return { ok: true, mounted: 0, total: 0, live: 0 }
    }

    // 切项目：旧项目的视图全部释放，避免两个项目的帧互相覆盖。
    if (activeProject !== null && activeProject !== id) {
      for (const entry of [...frames.values()]) destroy(entry)
    }
    activeProject = id

    const entries = Array.isArray(list) ? list : []
    const keep = new Set()
    let mounted = 0
    for (const item of entries.slice(0, MAX_FRAMES)) {
      const nodeId = String((item && item.nodeId) || '')
      if (!nodeId) continue
      const url = allowedUrl(item.url)
      if (url === null) continue
      const key = `${id}\u0000${nodeId}`
      let entry = frames.get(key)
      if (!entry) entry = create(id, nodeId, url)
      if (entry.url !== url && url !== 'about:blank') {
        entry.url = url
        entry.loaded = false
        void entry.view.webContents.loadURL(url).catch(() => {})
      }
      // 屏幕外或过小的帧：只隐藏，保留滚动位置与页面状态
      const wantsVisible = visible && item.visible !== false
      entry.lastSeen = Date.now()
      apply(entry, item, item.zoom, wantsVisible)
      if (wantsVisible) mounted += 1
      keep.add(key)
    }

    // 不在本次快照里的帧：宽限期内存活，超时才销毁
    const now = Date.now()
    for (const entry of [...frames.values()]) {
      if (keep.has(entry.key)) continue
      const stale = now - entry.lastSeen > KEEP_ALIVE_MS
      if (stale) {
        destroy(entry)
        continue
      }
      apply(entry, entry.rect || { x: 0, y: 0, width: 1, height: 1 }, entry.zoom, false)
    }

    // 活视图上限：优先回收最久未见且当前不可见的那批
    const alive = [...frames.values()]
    if (alive.length > MAX_LIVE_VIEWS) {
      alive
        .sort((a, b) => a.lastSeen - b.lastSeen)
        .slice(0, alive.length - MAX_LIVE_VIEWS)
        .forEach((entry) => {
          if (!entry.visible) destroy(entry)
        })
    }
    return { ok: true, mounted, total: frames.size, live: frames.size }
  }

  function entryOf(projectId, nodeId) {
    return frames.get(`${String(projectId)}\u0000${String(nodeId)}`)
  }

  function reload({ projectId, nodeId } = {}) {
    const entry = entryOf(projectId, nodeId)
    if (!entry) return { ok: false, reason: '帧未挂载' }
    try {
      entry.loaded = false
      entry.view.webContents.reload()
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: String((error && error.message) || error) }
    }
  }

  function goBack({ projectId, nodeId } = {}) {
    const entry = entryOf(projectId, nodeId)
    if (!entry) return { ok: false, reason: '帧未挂载' }
    const history = entry.view.webContents.navigationHistory
    if (typeof history.canGoBack === 'function' && !history.canGoBack()) {
      return { ok: false, reason: '没有可后退的历史' }
    }
    history.goBack()
    return { ok: true }
  }

  function goForward({ projectId, nodeId } = {}) {
    const entry = entryOf(projectId, nodeId)
    if (!entry) return { ok: false, reason: '帧未挂载' }
    const history = entry.view.webContents.navigationHistory
    if (typeof history.canGoForward === 'function' && !history.canGoForward()) {
      return { ok: false, reason: '没有可前进的历史' }
    }
    history.goForward()
    return { ok: true }
  }

  /**
   * 在帧里选元素：复用浏览器的注入式检查器（不依赖 devtools 协议）。
   * 返回的元素信息属于不可信页面数据，调用方只当上下文用。
   */
  async function pickElement({ projectId, nodeId, timeoutMs = 60_000 } = {}) {
    const entry = entryOf(projectId, nodeId)
    if (!entry) return { ok: false, reason: '帧未挂载' }
    const contents = entry.view.webContents
    if (contents.isDestroyed()) return { ok: false, reason: '帧已销毁' }
    // 隐藏的帧无法接收鼠标事件：先临时显示，选完再恢复原可见性
    const wasVisible = entry.visible
    if (!wasVisible) {
      entry.view.setVisible(true)
      entry.view.setBounds(entry.rect || { x: 0, y: 0, width: 1, height: 1 })
    }
    try {
      const task = await inspector.beginElementSelection(contents, { timeoutMs })
      const result = await task.result
      const selected =
        result && result.selected ? inspector.sanitizeElementInfo(result.selected) : null
      if (!selected) {
        return {
          ok: false,
          reason: String((result && result.reason) || 'cancelled')
        }
      }
      return { ok: true, selected }
    } catch (error) {
      return { ok: false, reason: String((error && error.message) || error) }
    } finally {
      if (!wasVisible) {
        entry.view.setVisible(false)
        entry.visible = false
      }
    }
  }

  /**
   * 把滚轮转给帧内页面：鼠标悬在帧上时，用户想滚的是页面，不是缩放画布。
   * 用 `sendInputEvent` 而不是 `executeJavaScript('window.scrollBy')`——后者会绕开
   * 页面自己的滚动容器与 overscroll 行为，在内层可滚区域上表现错误。
   *
   * 隐藏的帧收到滚轮也不会有副作用（没有渲染就不会滚动），所以不额外判可见性。
   */
  async function wheel({ projectId, nodeId, x = 0, y = 0, deltaX = 0, deltaY = 0 } = {}) {
    const entry = entryOf(projectId, nodeId)
    if (!entry) return { ok: false, reason: '帧未挂载' }
    const contents = entry.view.webContents
    if (contents.isDestroyed()) return { ok: false, reason: '帧已销毁' }
    try {
      contents.sendInputEvent({
        type: 'mouseWheel',
        x: Math.round(Number(x) || 0),
        y: Math.round(Number(y) || 0),
        deltaX: Math.round(Number(deltaX) || 0),
        deltaY: Math.round(Number(deltaY) || 0),
        canScroll: true
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: String((error && error.message) || error) }
    }
  }

  function cancelPick({ projectId, nodeId } = {}) {
    const entry = entryOf(projectId, nodeId)
    if (!entry) return { ok: false }
    try {
      inspector.cancelElementSelection(entry.view.webContents)
    } catch {
      // 帧可能已经销毁
    }
    return { ok: true }
  }

  /** 截图：只用于画布缩略图与 Agent 读图，不改变视图可见性。 */
  async function capture({ projectId, nodeId, maxWidth = 960 } = {}) {
    const entry = frames.get(`${String(projectId)}\u0000${String(nodeId)}`)
    if (!entry) return { ok: false, reason: '帧未挂载' }
    try {
      const image = await entry.view.webContents.capturePage()
      if (image.isEmpty()) return { ok: false, reason: '帧尚未绘制' }
      const size = image.getSize()
      const scale = size.width > maxWidth ? maxWidth / size.width : 1
      const resized = scale < 1 ? image.resize({ width: Math.round(size.width * scale) }) : image
      return {
        ok: true,
        dataUrl: `data:image/png;base64,${resized.toPNG().toString('base64')}`,
        width: resized.getSize().width,
        height: resized.getSize().height
      }
    } catch (error) {
      return { ok: false, reason: String((error && error.message) || error) }
    }
  }

  function state({ projectId } = {}) {
    const id = String(projectId || '')
    return [...frames.values()]
      .filter((entry) => entry.projectId === id)
      .map((entry) => ({
        nodeId: entry.nodeId,
        url: entry.url,
        loaded: entry.loaded,
        visible: entry.visible,
        rect: entry.rect,
        zoom: entry.zoom
      }))
  }

  let sweepTimer = null

  function startSweep() {
    if (sweepTimer) return
    sweepTimer = setInterval(() => {
      const now = Date.now()
      for (const entry of [...frames.values()]) {
        if (!entry.visible && now - entry.lastSeen > KEEP_ALIVE_MS) destroy(entry)
      }
    }, 60_000)
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref()
  }

  function dispose() {
    if (sweepTimer) {
      clearInterval(sweepTimer)
      sweepTimer = null
    }
    for (const entry of [...frames.values()]) destroy(entry)
    activeProject = null
  }

  startSweep()
  return {
    sync,
    capture,
    reload,
    goBack,
    goForward,
    pickElement,
    cancelPick,
    wheel,
    state,
    dispose
  }
}

function registerFrameIpc({ ipcMain, service, isMainWindow }) {
  const handle = (channel, fn) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, payload) => {
      if (!isMainWindow(event.sender)) throw new Error('仅主窗口可控制画布帧')
      return fn(payload || {})
    })
  }
  handle('canvas:frames:sync', (payload) => service.sync(payload))
  handle('canvas:frames:state', (payload) => service.state(payload))
  handle('canvas:frames:capture', (payload) => service.capture(payload))
  handle('canvas:frames:wheel', (payload) => service.wheel(payload))
}

module.exports = {
  PARTITION,
  MAX_FRAMES,
  createFrameService,
  registerFrameIpc,
  allowedUrl,
  clampZoom
}
