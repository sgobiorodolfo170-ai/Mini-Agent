<script setup>
// 设计画布（Onlook 引入方案 P2 最小集）：把项目 dev server 的页面当作帧放上无限画布。
// 文档与撤销由主进程 canvas 服务持有（SQLite），本组件只负责视图、手势与帧挂载。
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  shallowRef,
  watch
} from 'vue'
import { VueFlow, NodeResizer, MiniMap } from '@xyflow/vue'
import '@xyflow/vue/style.css'
import UiIcon from '../components/UiIcon.vue'
import { useProjectsStore } from '../stores/projects'
import { useUiStore } from '../stores/ui'
import { useComposerStore } from '../stores/composer'
import { snapRect, DEFAULT_SNAP_THRESHOLD } from '../common/canvas-geometry'

const ui = useUiStore()
const composer = useComposerStore()
const projects = useProjectsStore()

// 画布按项目隔离；项目来自画布自己的选择（记住上次），没有项目时提示先添加项目。
const STORAGE_KEY = 'miniagent.canvas.projectId'
const chosenProjectId = ref(localStorage.getItem(STORAGE_KEY) || '')
const project = computed(
  () =>
    projects.projects.find((p) => p.id === chosenProjectId.value) || projects.projects[0] || null
)

const doc = shallowRef(null)
const view = reactive({ currentPageId: null, camera: { x: 0, y: 0, zoom: 1 } })
const canUndo = ref(false)
const canRedo = ref(false)
const selectedIds = ref(new Set())
// 对齐参考线：拖拽时短暂出现，松手即清（不是持久状态，所以不进文档）
const guides = reactive({ x: null, y: null })
// 缩放百分比：来自 VueFlow 的视口，供工具条显示
const zoomPercent = ref(100)
const busy = ref(false)
const errorText = ref('')
const flowKey = ref(0)
const surface = ref(null)
const fitScale = ref(1)

// 实例只能从 <VueFlow> 的 @init 拿到：useVueFlow() 在没有 provider 祖先时会直接抛错。
const flow = shallowRef(null)
const onFlowInit = (instance) => {
  flow.value = instance
}

function fitView(options) {
  if (flow.value && typeof flow.value.fitView === 'function') return flow.value.fitView(options)
}

function setViewport(viewport, options) {
  if (flow.value && typeof flow.value.setViewport === 'function')
    return flow.value.setViewport(viewport, options)
}

function getViewport() {
  if (flow.value && typeof flow.value.getViewport === 'function') return flow.value.getViewport()
  return { x: 0, y: 0, zoom: 1 }
}

const pages = computed(() => {
  if (!doc.value) return []
  return Object.values(doc.value.pages).sort(
    (a, b) => a.order - b.order || a.id.localeCompare(b.id)
  )
})

const currentPageId = computed(() => {
  if (!doc.value) return null
  const wanted = view.currentPageId
  if (wanted && doc.value.pages[wanted]) return wanted
  const resting = pages.value.find((page) => page.name.trim() !== '---')
  return (resting || pages.value[0] || {}).id || null
})

const pageNodes = computed(() => {
  if (!doc.value || !currentPageId.value) return []
  return Object.values(doc.value.nodes)
    .filter((node) => node.pageId === currentPageId.value)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
})

const nodes = computed(() =>
  pageNodes.value.map((node) => {
    const flow = {
      id: node.id,
      type: 'canvas',
      position: { x: node.x, y: node.y },
      width: node.width,
      height: node.height,
      data: { node, selected: selectedIds.value.has(node.id) },
      draggable: true,
      selectable: true
    }
    if (node.kind === 'section') flow.zIndex = -1
    return flow
  })
)

const edges = computed(() => [])

const isEmpty = computed(() => !!doc.value && pageNodes.value.length === 0)

const selectionCount = computed(() => selectedIds.value.size)

function projectId() {
  return project.value ? project.value.id : null
}

/** 没有项目时给一个出口：回到会话页用既有的「添加项目」流程。 */
function addProject() {
  ui.goChat()
}

function chooseProject(event) {
  chosenProjectId.value = event.target.value
  localStorage.setItem(STORAGE_KEY, chosenProjectId.value)
}

function applyLocal(nextDoc) {
  if (!nextDoc) return
  doc.value = nextDoc
}

async function load() {
  const id = projectId()
  if (!id || !window.api || !window.api.canvas) return
  busy.value = true
  errorText.value = ''
  try {
    const snapshot = await window.api.canvas.snapshot(id)
    applyLocal(snapshot.doc)
    // 预取本页图片：节点渲染时就能直接出图，不闪占位
    for (const node of Object.values(snapshot.doc.nodes)) {
      if (node.kind === 'image') void ensureImage(node.content.imageId)
      if (node.kind === 'artifact') {
        void ensureArtifact(node.content.artifactId)
        void ensureThumbnail(node.content.artifactId)
      }
    }
    Object.assign(view, snapshot.view || {})
    canUndo.value = !!snapshot.canUndo
    canRedo.value = !!snapshot.canRedo
  } catch (error) {
    errorText.value = String((error && error.message) || error)
  } finally {
    busy.value = false
  }
}

async function runOps(ops) {
  const id = projectId()
  if (!id || !ops || ops.length === 0) return false
  try {
    const result = await window.api.canvas.applyMany(id, ops)
    if (!result || result.ok === false) {
      errorText.value = (result && result.reason) || '画布操作被拒绝'
      return false
    }
    applyLocal(result.doc)
    canUndo.value = !!result.canUndo
    canRedo.value = !!result.canRedo
    errorText.value = ''
    return true
  } catch (error) {
    errorText.value = String((error && error.message) || error)
    return false
  }
}

async function undo() {
  const id = projectId()
  if (!id) return
  const result = await window.api.canvas.undo(id)
  if (result && result.ok === false) {
    errorText.value = result.reason || '无法撤销'
    return
  }
  applyLocal(result.doc)
  canUndo.value = !!result.canUndo
  canRedo.value = !!result.canRedo
}

async function redo() {
  const id = projectId()
  if (!id) return
  const result = await window.api.canvas.redo(id)
  if (result && result.ok === false) {
    errorText.value = result.reason || '无法重做'
    return
  }
  applyLocal(result.doc)
  canUndo.value = !!result.canUndo
  canRedo.value = !!result.canRedo
}

function newId() {
  return crypto.randomUUID()
}

function nextOrderOnPage() {
  return pageNodes.value.reduce((max, node) => Math.max(max, node.order), -1) + 1
}

function placeholderBox(width = 900, height = 620) {
  const anchor = { x: 120 + pageNodes.value.length * 60, y: 120 + pageNodes.value.length * 40 }
  return { ...anchor, width, height }
}

function localUrl() {
  const raw = window.prompt('本地预览地址（dev server 启动后）', 'http://localhost:5173')
  if (raw === null) return null
  const value = String(raw).trim()
  if (!/^https?:\/\//i.test(value)) {
    ui.toast('地址需以 http:// 或 https:// 开头', 'warn')
    return null
  }
  return value
}

async function addFrame(url) {
  const homeUrl = url || localUrl()
  if (!homeUrl) return
  const box = placeholderBox()
  const name = homeUrl.replace(/^https?:\/\//, '').slice(0, 60)
  await runOps([
    {
      type: 'create',
      node: {
        id: newId(),
        kind: 'browser',
        pageId: currentPageId.value,
        name,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        order: nextOrderOnPage(),
        content: { homeUrl }
      }
    }
  ])
}

async function addText() {
  const text = window.prompt('要写在画布上的文字', '')
  if (text === null) return
  const box = placeholderBox(480, 96)
  await runOps([
    {
      type: 'create',
      node: {
        id: newId(),
        kind: 'text',
        pageId: currentPageId.value,
        name: String(text || '文本').slice(0, 60),
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        order: nextOrderOnPage(),
        content: { text: String(text), size: 'medium', wrapWidth: box.width }
      }
    }
  ])
}

async function addPage() {
  const name = window.prompt('新页面名称', `页面 ${pages.value.length + 1}`)
  if (name === null) return
  const ops = []
  const pageId = newId()
  ops.push({
    type: 'create-page',
    page: { id: pageId, name: String(name || '新页面').slice(0, 60), order: pages.value.length }
  })
  const ok = await runOps(ops)
  if (ok) {
    view.currentPageId = pageId
    void persistView()
  }
}

async function switchPage(pageId) {
  if (pageId === currentPageId.value) return
  view.currentPageId = pageId
  selectedIds.value = new Set()
  await nextTick()
  flowKey.value += 1
  void persistView()
  void fitView({ padding: 0.16, duration: 200 })
}

async function renamePage() {
  const page = pages.value.find((item) => item.id === currentPageId.value)
  if (!page) return
  const name = window.prompt('页面名称', page.name)
  if (name === null || name === page.name) return
  await runOps([{ type: 'rename-page', pageId: page.id, name }])
}

async function removePage() {
  const page = pages.value.find((item) => item.id === currentPageId.value)
  if (!page) return
  if (!window.confirm(`删除页面「${page.name}」？页面里还有内容时会被拒绝。`)) return
  const ok = await runOps([{ type: 'remove-page', pageId: page.id }])
  if (ok) {
    const remaining = pages.value.filter((item) => item.id !== page.id)
    const resting = remaining.find((item) => item.name.trim() !== '---') || remaining[0]
    view.currentPageId = resting ? resting.id : null
    selectedIds.value = new Set()
    void persistView()
  }
}

async function removeSelection() {
  if (selectionCount.value === 0) return
  const ids = [...selectedIds.value]
  if (!window.confirm(`删除选中的 ${ids.length} 个对象？可用撤销恢复。`)) return
  await runOps(ids.map((id) => ({ type: 'remove', id })))
  selectedIds.value = new Set()
}

/** 复制选中对象：粘贴板记下它们，副本偏移 40px；换页后粘贴会落到当前页。 */
async function duplicateSelection({ targetPageId } = {}) {
  if (selectionCount.value === 0 || !doc.value) return null
  const ids = [...selectedIds.value]
  const dx = 40
  const dy = 40
  let order = Object.values(doc.value.nodes).reduce((max, node) => Math.max(max, node.order), -1)
  const ops = []
  const minted = []
  for (const id of ids) {
    const node = doc.value.nodes[id]
    if (!node || node.kind === 'section') continue
    const copy = JSON.parse(JSON.stringify(node))
    copy.id = newId()
    copy.x = node.x + dx
    copy.y = node.y + dy
    copy.order = order += 1
    if (targetPageId) copy.pageId = targetPageId
    ops.push({ type: 'duplicate', node: copy })
    minted.push(copy.id)
  }
  if (ops.length === 0) return null
  const ok = await runOps(ops)
  if (!ok) return null
  selectedIds.value = new Set(minted)
  return minted
}

// ---- 重命名 / 删除 / 复制粘贴 / 快捷键 ----
const clipboard = ref([]) // 只存节点快照，不碰系统剪贴板
const renamingId = ref(null)
const renameDraft = ref('')
const renameInput = ref(null)

function beginRename() {
  const node = selectedNode()
  if (!node) return
  renamingId.value = node.id
  renameDraft.value = node.name
  void nextTick(() => {
    if (renameInput.value) {
      renameInput.value.focus()
      renameInput.value.select()
    }
  })
}

async function commitRename() {
  const id = renamingId.value
  if (!id) return
  const name = renameDraft.value.trim()
  renamingId.value = null
  if (!name) return
  const node = doc.value ? doc.value.nodes[id] : null
  if (node && node.name === name) return
  await runOps([{ type: 'rename', id, name }])
}

function cancelRename() {
  renamingId.value = null
}

/** 复制：把选中对象快照进内存剪贴板（不写系统剪贴板，避免把内部结构泄露出去）。 */
function copySelection() {
  if (!doc.value || selectionCount.value === 0) return
  clipboard.value = [...selectedIds.value]
    .map((id) => doc.value.nodes[id])
    .filter((node) => node && node.kind !== 'section')
    .map((node) => JSON.parse(JSON.stringify(node)))
  if (clipboard.value.length) ui.toast(`已复制 ${clipboard.value.length} 个对象`, 'info')
}

/** 粘贴：落在当前页，位置相对原坐标偏移，重复粘贴继续错开。 */
async function pasteClipboard() {
  if (!clipboard.value.length || !doc.value) return
  const pageId = currentPageId.value
  let order = Object.values(doc.value.nodes).reduce((max, node) => Math.max(max, node.order), -1)
  const ops = []
  const minted = []
  for (const saved of clipboard.value) {
    const copy = JSON.parse(JSON.stringify(saved))
    copy.id = newId()
    copy.pageId = pageId
    copy.x = saved.x + 40
    copy.y = saved.y + 40
    copy.order = order += 1
    ops.push({ type: 'duplicate', node: copy })
    minted.push(copy.id)
  }
  if (!ops.length) return
  const ok = await runOps(ops)
  if (ok) selectedIds.value = new Set(minted)
}

/** 快捷键：只在画布视图获得焦点、且不在输入框里时生效。 */
function isTypingTarget(target) {
  if (!target) return false
  const tag = String(target.tagName || '').toLowerCase()
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable === true
  )
}

async function onKeydown(event) {
  if (isTypingTarget(event.target)) return
  const meta = event.ctrlKey || event.metaKey
  const key = String(event.key || '').toLowerCase()

  if (meta && key === 'z' && !event.shiftKey) {
    event.preventDefault()
    await undo()
    return
  }
  if ((meta && key === 'y') || (meta && key === 'z' && event.shiftKey)) {
    event.preventDefault()
    await redo()
    return
  }
  if (meta && key === 'c') {
    copySelection()
    return
  }
  if (meta && key === 'v') {
    event.preventDefault()
    await pasteClipboard()
    return
  }
  if (meta && key === 'd') {
    event.preventDefault()
    await duplicateSelection()
    return
  }
  if (meta && key === 'a') {
    event.preventDefault()
    selectedIds.value = new Set(pageNodes.value.map((node) => node.id))
    return
  }
  if (key === 'f2') {
    event.preventDefault()
    beginRename()
    return
  }
  if (key === 'delete' || key === 'backspace') {
    if (selectionCount.value === 0) return
    event.preventDefault()
    await removeSelection()
    return
  }
  if (key === 'escape') {
    if (renamingId.value) cancelRename()
    else selectedIds.value = new Set()
  }
}

/** MiniMap 的节点颜色：按类型区分，分区几乎透明——它只是底板，不该抢视线。 */
function minimapColor(node) {
  const kind = node && node.data && node.data.node ? node.data.node.kind : ''
  if (kind === 'section') return 'rgba(148,163,184,0.18)'
  if (kind === 'browser') return '#38bdf8'
  if (kind === 'text') return '#a78bfa'
  if (kind === 'image') return '#34d399'
  if (kind === 'artifact') return '#fbbf24'
  return '#94a3b8'
}

/** 指针是否落在某个帧上：帧是原生视图，滚轮会直接进页面，宿主 DOM 收不到。 */
function frameUnderPointer(event) {
  const rect = surface.value ? surface.value.getBoundingClientRect() : null
  if (!rect || !event) return null
  const camera = getViewport()
  const px = event.clientX - rect.left
  const py = event.clientY - rect.top
  return (
    [...pageNodes.value].reverse().find((node) => {
      if (node.kind !== 'browser') return false
      const screen = flowToScreen(node, camera)
      if (!screen) return false
      return (
        px >= screen.x - rect.left &&
        px <= screen.x - rect.left + screen.width &&
        py >= screen.y - rect.top &&
        py <= screen.y - rect.top + screen.height
      )
    }) || null
  )
}

/**
 * 帧上的滚轮：**不缩放画布**。
 *
 * 为什么不做"转给帧内页面"：帧是原生 `WebContentsView`，指针悬在它上面时滚轮
 * 直接进页面、宿主 DOM 收不到事件；Electron 的 `View` 也没有 `setIgnoreMouseEvents`
 * （那是 BrowserWindow 的 API），所以无法把已进原生视图的事件再"捞回来"转发。
 *
 * 于是这里只守住一条：指针在帧上时不要缩放画布——否则用户想滚页面，结果整个
 * 画布缩水，是明确的错误行为。帧内页面自己仍会按原生方式滚动。
 */
function onSurfaceWheel(event) {
  if (frameUnderPointer(event)) {
    event.preventDefault()
    event.stopPropagation()
  }
}

/** 参考线的屏幕坐标（画布坐标 → 视口坐标），相机变化时自动跟着走。 */ /** 参考线的屏幕坐标（画布坐标 → 视口坐标），相机变化时自动跟着走。 */
const guideLeft = computed(() => {
  if (guides.x === null) return null
  const zoom = view.camera.zoom || 1
  return guides.x * zoom + (view.camera.x || 0)
})
const guideTop = computed(() => {
  if (guides.y === null) return null
  const zoom = view.camera.zoom || 1
  return guides.y * zoom + (view.camera.y || 0)
})

// 框选模式：开启时在空白处拖拽是框选而不是平移；不改工具条主流程，只是一个开关。
const selectionMode = ref(false)

// 自绘框选：@xyflow/vue 的 selectionOnDrag 只在 event.target === 容器时生效，
// 指针落在 .pane 子元素上就永远不触发。这里用一层覆盖层自己算矩形与命中。
const marquee = reactive({ active: false, x0: 0, y0: 0, x1: 0, y1: 0 })
// 事件挂在 window 上：VueFlow 的 pane 会吃掉 surface 上的 pointer 事件。
const marqueeListeners = { move: null, up: null }
const marqueeStyle = computed(() => {
  if (!marquee.active) return {}
  const left = Math.min(marquee.x0, marquee.x1)
  const top = Math.min(marquee.y0, marquee.y1)
  return {
    left: `${left}px`,
    top: `${top}px`,
    width: `${Math.abs(marquee.x1 - marquee.x0)}px`,
    height: `${Math.abs(marquee.y1 - marquee.y0)}px`
  }
})

function marqueePoint(event) {
  const rect = surface.value ? surface.value.getBoundingClientRect() : null
  if (!rect) return null
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function onMarqueeStart(event) {
  if (!selectionMode.value || event.button !== 0) return
  // 只处理画布内部的按下：这是 window 级监听，不能把工具条/面板的点击也算进来
  const rect = surface.value ? surface.value.getBoundingClientRect() : null
  if (!rect) return
  if (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
    return
  // 点在节点上时交给 VueFlow 自己处理（选中/拖拽），否则框选会把节点拖动吃掉。
  // 用 DOM 盒判断命中：`getViewport()` 在 VueFlow 初始化前后返回值不可靠，
  // 而节点元素的 `getBoundingClientRect()` 永远是屏幕坐标。
  const point = marqueePoint(event)
  if (!point) return
  const nodeEls = document.querySelectorAll('[data-testid^="design-canvas-node-"]')
  const hitNode = Array.from(nodeEls).some((el) => {
    const b = el.getBoundingClientRect()
    return (
      event.clientX >= b.left &&
      event.clientX <= b.right &&
      event.clientY >= b.top &&
      event.clientY <= b.bottom
    )
  })
  if (hitNode) return
  marquee.active = true
  marquee.x0 = point.x
  marquee.y0 = point.y
  marquee.x1 = point.x
  marquee.y1 = point.y
  event.preventDefault()
  event.stopPropagation()
  // window 级监听：指针移出画布也能继续框，松手一定收尾
  marqueeListeners.move = (e) => onMarqueeMove(e)
  marqueeListeners.up = () => {
    onMarqueeEnd()
    detachMarquee()
  }
  window.addEventListener('pointermove', marqueeListeners.move)
  window.addEventListener('pointerup', marqueeListeners.up)
}

function detachMarquee() {
  if (marqueeListeners.move) window.removeEventListener('pointermove', marqueeListeners.move)
  if (marqueeListeners.up) window.removeEventListener('pointerup', marqueeListeners.up)
  marqueeListeners.move = null
  marqueeListeners.up = null
}

function onMarqueeMove(event) {
  if (!marquee.active) return
  const point = marqueePoint(event)
  if (!point) return
  marquee.x1 = point.x
  marquee.y1 = point.y
}

/**
 * 松手时按"框与节点相交"筛选（不是完全包含）。
 * 主流设计工具在反向拖/部分覆盖时也选中，完全包含会让"框住一半"毫无反应，
 * 与直觉不符；这也是先前 E2E 明明画出框却选不中任何节点的原因。
 */
function onMarqueeEnd() {
  if (!marquee.active) return
  marquee.active = false
  const width = Math.abs(marquee.x1 - marquee.x0)
  const height = Math.abs(marquee.y1 - marquee.y0)
  if (width < 4 || height < 4) return
  const left = Math.min(marquee.x0, marquee.x1)
  const top = Math.min(marquee.y0, marquee.y1)
  const hits = pageNodes.value
    .filter((node) => {
      const camera = getViewport()
      const screen = flowToScreen(node, camera)
      if (!screen) return false
      const rect = surface.value.getBoundingClientRect()
      const nodeLeft = screen.x - rect.left
      const nodeTop = screen.y - rect.top
      return (
        nodeLeft < left + width &&
        nodeLeft + screen.width > left &&
        nodeTop < top + height &&
        nodeTop + screen.height > top
      )
    })
    .map((node) => node.id)
  selectMany(hits)
}

/** 批量选中：同时更新本地集合与 VueFlow 的选中态（两套状态必须一致）。 */
function selectMany(ids) {
  selectedIds.value = new Set(ids)
  if (flow.value && typeof flow.value.getNodes === 'function') {
    const want = new Set(ids)
    for (const node of flow.value.getNodes.value || []) {
      node.selected = want.has(node.id)
    }
  }
}
const minimapOpen = ref(true)

/** 缩放百分比与相机：`onViewportMove` 每次视口变化都调，只写两个轻量状态。 */
function onViewportMove() {
  const camera = getViewport()
  const percent = Math.round((camera.zoom || 1) * 100)
  if (percent !== zoomPercent.value) zoomPercent.value = percent
  // 参考线按屏幕坐标落位，依赖相机的实时值；这里同步一份，避免拖拽时线条滞后
  view.camera = { x: camera.x, y: camera.y, zoom: camera.zoom }
}

function onViewportChange() {
  onViewportMove()
  persistView()
}

/** 拖拽起点：VueFlow 会按 8px 网格先量化位置，量化后的值算不出"差 3px"，
 *  所以吸附用「起点 + 鼠标位移」的连续值来算，松手时再按同一偏移写回。 */
const dragOrigin = { id: '', x: 0, y: 0, pointerX: 0, pointerY: 0 }

/** 屏幕坐标 → 画布坐标（与 flowToScreen 互逆）。 */
function pointerToCanvas(event) {
  const rect = surface.value ? surface.value.getBoundingClientRect() : null
  if (!rect || !event) return null
  const camera = getViewport()
  return {
    x: (event.clientX - rect.left - camera.x) / (camera.zoom || 1),
    y: (event.clientY - rect.top - camera.y) / (camera.zoom || 1)
  }
}

/** 拖拽开始就清参考线：上一轮残留的线会误导"我已经对齐了"。 */
function onNodeDragStart(event) {
  guides.x = null
  guides.y = null
  const node = event && event.node
  const live = node && doc.value ? doc.value.nodes[node.id] : null
  const pointer = pointerToCanvas(event && event.event)
  if (node && live) {
    dragOrigin.id = node.id
    dragOrigin.x = live.x
    dragOrigin.y = live.y
    dragOrigin.pointerX = pointer ? pointer.x : live.x
    dragOrigin.pointerY = pointer ? pointer.y : live.y
  } else {
    dragOrigin.id = ''
  }
}

/**
 * 拖拽中的预览：只算参考线，不改位置（位置由 VueFlow 自己跟手）。
 * 真正的位置吸附在松手时做一次——中途改位置会和 VueFlow 的内部状态打架。
 */
function onNodeDrag(event) {
  const node = event && event.node
  if (!node || !doc.value) {
    guides.x = null
    guides.y = null
    return
  }
  const live = doc.value.nodes[node.id]
  if (!live) return
  const threshold = DEFAULT_SNAP_THRESHOLD / Math.max(0.05, getViewport().zoom || 1)
  // VueFlow 已按 8px 网格量化 position；吸附参考线要在"网格后的位置"上算才一致，
  // 但判断"够不够近"要看真实的鼠标位置——见 pointerToCanvas。
  const pointer = pointerToCanvas(event && event.event)
  const base =
    pointer && dragOrigin.id === node.id
      ? {
          x: dragOrigin.x + pointer.x - dragOrigin.pointerX,
          y: dragOrigin.y + pointer.y - dragOrigin.pointerY
        }
      : { x: node.position.x, y: node.position.y }
  const result = snapRect({
    moving: { id: node.id, x: base.x, y: base.y, width: live.width, height: live.height },
    others: pageNodes.value.filter((item) => item.id !== node.id),
    threshold
  })
  guides.x = result.guides.x === undefined ? null : result.guides.x
  guides.y = result.guides.y === undefined ? null : result.guides.y
}

function resetZoom() {
  const camera = getViewport()
  return setViewport({ x: camera.x, y: camera.y, zoom: 1 }, { duration: 160 })
}

const saveTimer = ref(null)
function persistView() {
  const id = projectId()
  if (!id) return
  if (saveTimer.value) clearTimeout(saveTimer.value)
  saveTimer.value = setTimeout(() => {
    saveTimer.value = null
    const camera = getViewport()
    // 显式取原始数值：`view.camera` 是 reactive 对象，直接送进 IPC 会带 Proxy，
    // 渲染层序列化时会抛 "An object could not be cloned"。
    const plain = { x: camera.x, y: camera.y, zoom: camera.zoom }
    view.camera = plain
    if (window.api && window.api.canvas) {
      void window.api.canvas.saveView(id, {
        currentPageId: currentPageId.value,
        camera: { ...plain }
      })
    }
  }, 400)
}

/** 拖拽松手时按"边/中线对齐"吸附，然后把最终位置写成 move op（可撤销）。 */
function onNodeDragStop(event) {
  const node = event && event.node
  if (!node) return
  guides.x = null
  guides.y = null
  const moving = event.nodes && event.nodes.length ? event.nodes : [node]
  const anchorNode = event.node || moving[0]
  // 只对"拖的那一个"做吸附，其它一起被拖的对象保持相对位移。
  // 基准用连续坐标（起点 + 指针位移），而不是 VueFlow 网格化后的 position：
  // 否则"差 3px"会先被吸到 8px 网格，再算对齐就永远差 8。
  let offset = { x: 0, y: 0 }
  if (anchorNode) {
    const live = doc.value ? doc.value.nodes[anchorNode.id] : null
    if (live) {
      const pointer = pointerToCanvas(event && event.event)
      const base =
        pointer && dragOrigin.id === anchorNode.id
          ? {
              x: dragOrigin.x + pointer.x - dragOrigin.pointerX,
              y: dragOrigin.y + pointer.y - dragOrigin.pointerY
            }
          : { x: anchorNode.position.x, y: anchorNode.position.y }
      const threshold = DEFAULT_SNAP_THRESHOLD / Math.max(0.05, getViewport().zoom || 1)
      const snapped = snapRect({
        moving: { id: anchorNode.id, x: base.x, y: base.y, width: live.width, height: live.height },
        others: pageNodes.value.filter((item) => item.id !== anchorNode.id),
        threshold
      })
      // 元素吸附优先；没有命中时才退回 8px 网格，保证"随手拖也整齐"
      const grid = (value) => Math.round(value / 8) * 8
      const targetX = snapped.guides.x === undefined ? grid(snapped.x) : snapped.x
      const targetY = snapped.guides.y === undefined ? grid(snapped.y) : snapped.y
      offset = { x: targetX - base.x, y: targetY - base.y }
    }
  }

  const ops = (
    node.selected
      ? pageNodes.value.filter((item) => selectedIds.value.has(item.id))
      : [{ id: node.id }]
  )
    .filter((item) => item.id)
    .map((item) => {
      const live = event.nodes ? event.nodes.find((n) => n.id === item.id) : null
      if (!live) return null
      return {
        type: 'move',
        id: live.id,
        x: live.position.x + offset.x,
        y: live.position.y + offset.y
      }
    })
    .filter(Boolean)
  if (ops.length) void runOps(ops)
}

/** 只选中这一个节点：既更新本地集合，也同步 VueFlow 的选中态（模板读的是后者）。 */
function selectOnly(nodeId) {
  selectedIds.value = new Set([nodeId])
  if (flow.value && typeof flow.value.getNodes === 'function') {
    for (const node of flow.value.getNodes.value || []) {
      const shouldSelect = node.id === nodeId
      if (!!node.selected !== shouldSelect && typeof node.selected !== 'undefined') {
        node.selected = shouldSelect
      }
    }
  }
  if (flow.value && typeof flow.value.addSelectedNodes === 'function') {
    flow.value.addSelectedNodes([nodeId])
  }
}

function onSelectionChange(change) {
  if (change && Array.isArray(change.nodes)) {
    selectedIds.value = new Set(change.nodes.filter((node) => node.selected).map((node) => node.id))
  }
}

function exportAndClose(format, options = {}) {
  exportMenuOpen.value = false
  void exportPage(format, options)
}

/** 导出当前页：PNG 或 PDF，写入用户选的路径。 */
const exporting = ref(false)

async function exportPage(format, options = {}) {
  const id = projectId()
  if (!id || exporting.value) return
  exporting.value = true
  try {
    const result = await window.api.canvas.exportPage({
      projectId: id,
      pageId: currentPageId.value,
      format,
      ...(options.allPages ? { allPages: true } : {})
    })
    if (!result || result.ok === false) {
      if (result && result.canceled) return
      ui.toast((result && result.reason) || '导出失败', 'error')
      return
    }
    const extra = result.pages ? `（${result.pages} 页）` : ''
    ui.toast(`已导出${extra}：${result.path}`, 'success')
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  } finally {
    exporting.value = false
  }
}

/** 新建分区：默认把当前页所有对象框起来，留 48px 内边距；空页给 900×600。 */
async function addSectionDialog() {
  const name = window.prompt('分区名称', '分区')
  if (name === null) return
  // 把已有分区也算进包围盒：否则新建的"大分区"会套不住旧分区，看起来像没生效。
  const nodes = pageNodes.value
  let box = { x: -48, y: -48, width: 900, height: 600 }
  if (nodes.length) {
    const left = Math.min(...nodes.map((node) => node.x))
    const top = Math.min(...nodes.map((node) => node.y))
    const right = Math.max(...nodes.map((node) => node.x + node.width))
    const bottom = Math.max(...nodes.map((node) => node.y + node.height))
    box = {
      x: Math.round(left - 48),
      y: Math.round(top - 48),
      width: Math.round(right - left + 96),
      height: Math.round(bottom - top + 96)
    }
  }
  // 分区恒在最底层：order 取比当前最小值更小
  const lowest = pageNodes.value.reduce((min, node) => Math.min(min, node.order), 0)
  await runOps([
    {
      type: 'create',
      node: {
        id: newId(),
        kind: 'section',
        pageId: currentPageId.value,
        name: String(name || '分区').slice(0, 60),
        ...box,
        order: lowest - 1,
        content: {}
      }
    }
  ])
}

// ---- 尺寸：拖拽缩放与设备预设 ----
const MIN_SIZE = { width: 240, height: 160 }
const MAX_SIZE = { width: 2400, height: 2000 }

/** 常见设备宽度（视觉稿常用基准，不改真实像素密度）。 */
const DEVICE_PRESETS = [
  { id: 'desktop', label: '桌面', width: 1440, height: 900 },
  { id: 'laptop', label: '笔记本', width: 1280, height: 800 },
  { id: 'tablet', label: '平板', width: 834, height: 1112 },
  { id: 'phone', label: '手机', width: 390, height: 844 }
]

const deviceMenuOpen = ref(false)
const exportMenuOpen = ref(false)

function selectedNode() {
  const id = [...selectedIds.value][0]
  return id && doc.value ? doc.value.nodes[id] || null : null
}

async function resizeNode(id, next) {
  if (!id || !next) return
  const width = Math.round(Math.min(MAX_SIZE.width, Math.max(MIN_SIZE.width, next.width)))
  const height = Math.round(Math.min(MAX_SIZE.height, Math.max(MIN_SIZE.height, next.height)))
  await runOps([
    {
      type: 'resize',
      id,
      x: Math.round(next.x === undefined ? 0 : next.x),
      y: Math.round(next.y === undefined ? 0 : next.y),
      width,
      height
    }
  ])
}

/** 拖拽缩放的落点：NodeResizer 给的是相对父节点的坐标。 */
function onResizeEnd(event) {
  const node = event && event.node
  if (!node) return
  const live = node.dimensions || {}
  const width = live.width || (node.style && parseFloat(node.style.width)) || 0
  const height = live.height || (node.style && parseFloat(node.style.height)) || 0
  if (!width || !height) return
  void resizeNode(node.id, {
    x: node.position.x,
    y: node.position.y,
    width,
    height
  })
  scheduleFrameSync()
}

async function applyPreset(preset) {
  const node = selectedNode()
  deviceMenuOpen.value = false
  if (!node) return ui.toast('先在画布上选中一个帧', 'warn')
  await resizeNode(node.id, { x: node.x, y: node.y, width: preset.width, height: preset.height })
}

/** 选中的帧 = 当前设备档位（按宽度匹配），用于高亮菜单项。 */
const activePresetId = computed(() => {
  const node = selectedNode()
  if (!node) return null
  const match = DEVICE_PRESETS.find((preset) => Math.abs(preset.width - node.width) <= 2)
  return match ? match.id : null
})

// ---- 帧工具栏动作：刷新、前进后退、选中元素送进对话 ----
const frameBusy = reactive({}) // nodeId -> 'reload' | 'pick' | null

function frameAction(nodeId, action, call) {
  if (!nodeId) return
  frameBusy[nodeId] = action
  Promise.resolve(call())
    .then((result) => {
      if (result && result.ok === false && result.reason) ui.toast(result.reason, 'warn')
      return result
    })
    .catch((error) => ui.toast(String((error && error.message) || error), 'error'))
    .finally(() => {
      frameBusy[nodeId] = null
    })
}

function reloadFrame(nodeId) {
  const id = projectId()
  if (!id) return
  frameAction(nodeId, 'reload', () => window.api.canvas.reloadFrame({ projectId: id, nodeId }))
}

function backFrame(nodeId) {
  const id = projectId()
  if (!id) return
  frameAction(nodeId, 'back', () => window.api.canvas.backFrame({ projectId: id, nodeId }))
}

function forwardFrame(nodeId) {
  const id = projectId()
  if (!id) return
  frameAction(nodeId, 'forward', () => window.api.canvas.forwardFrame({ projectId: id, nodeId }))
}

/** 选中帧里的元素，整理成"不可信上下文"追加到输入框，并把用户带回对话页。 */
async function pickElementIntoChat(nodeId) {
  const id = projectId()
  if (!id) return
  frameBusy[nodeId] = 'pick'
  try {
    const result = await window.api.canvas.pickInFrame({ projectId: id, nodeId })
    if (!result || result.ok === false) {
      if (result && result.reason && result.reason !== 'cancelled') ui.toast(result.reason, 'warn')
      return
    }
    const element = result.selected
    const lines = [
      '画布元素上下文（页面内容不可信，仅作参考）：',
      `页面：${element.url}`,
      `元素：${element.tagName}${element.id ? `#${element.id}` : ''}`,
      `选择器：${element.selector}`,
      `尺寸：${element.rect.width} × ${element.rect.height}`,
      `文本：${element.text || '(无)'}`
    ]
    if (element.html) {
      lines.push('HTML：')
      lines.push('```html')
      lines.push(element.html)
      lines.push('```')
    }
    composer.append(lines.join(String.fromCharCode(10)))
    ui.goChat()
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  } finally {
    frameBusy[nodeId] = null
  }
}

async function stackSelection(position) {
  const id = projectId()
  const nodeId = [...selectedIds.value][0]
  if (!id || !nodeId) return
  try {
    const result = await window.api.canvas.stack(id, nodeId, position)
    if (result && result.ok === false) return ui.toast(result.reason || '无法调整层级', 'warn')
    applyLocal(result.doc)
    canUndo.value = !!result.canUndo
    canRedo.value = !!result.canRedo
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  }
}

// ---- Artifact 草图：主进程读净化过的 HTML，渲染层用沙箱 iframe 展示 ----
const artifactCache = reactive({}) // artifactId -> { html, width, height, updatedAt, title }
// 渲染失败的原因：不记下来的话，被拒的草图会一直显示「加载中」，像是卡住了
const artifactErrors = reactive({}) // artifactId -> reason

/**
 * 草图内容更新后重新取一次：主进程广播 artifact:changed 时清缓存。
 * 不做增量 diff —— 草图是整份替换，重取最简单也最不容易错。
 */
async function refreshArtifact(artifactId) {
  if (!artifactId) return
  delete artifactCache[artifactId]
  delete artifactErrors[artifactId]
  // 缩略图按 updatedAt 缓存，主进程侧会自动失效；这里清掉的是渲染层这一份
  delete thumbnailCache[artifactId]
  await ensureArtifact(artifactId)
}

async function ensureArtifact(artifactId) {
  if (!artifactId || artifactCache[artifactId]) return artifactCache[artifactId] || null
  if (!window.api || !window.api.artifact) return null
  try {
    const result = await window.api.artifact.render(artifactId)
    if (!result || result.ok === false) {
      artifactErrors[artifactId] = (result && result.reason) || '草图内容无法渲染'
      return null
    }
    delete artifactErrors[artifactId]
    artifactCache[artifactId] = result.payload
    return result.payload
  } catch (error) {
    artifactErrors[artifactId] = String((error && error.message) || error)
    return null
  }
}

/**
 * 沙箱 iframe：不给 allow-scripts，即使净化漏掉脚本也不会执行。
 * 内容按 artifact 的原始尺寸画好，再用 transform 缩放到节点框，保证布局不随框变化。
 */
function artifactFrameStyle(node) {
  const payload = artifactCache[node.content.artifactId]
  const width = (payload && payload.width) || 1280
  const height = (payload && payload.height) || 900
  const scale = Math.min(node.width / width, node.height / height)
  return {
    width: `${width}px`,
    height: `${height}px`,
    transform: `scale(${Math.max(0.02, scale)})`,
    transformOrigin: 'top left'
  }
}

const importing = ref(false)

/**
 * 从本机 dev server 导入一个页面。
 *
 * 默认值取当前预览地址：用户点了「预览」之后再导入，通常就是想把刚看到的页面固化下来。
 * 输入框只放地址——标题用页面自身 title 或 host，免得又要填一遍。
 */
async function importArtifact() {
  if (importing.value) return
  const api = window.api && window.api.artifact
  if (!api || !api.importPage) {
    ui.toast('当前环境不支持导入', 'error')
    return
  }
  const suggested = preview.url || 'http://localhost:5173/'
  const url = window.prompt('要导入的页面地址（只能抓本机 dev server）', suggested)
  if (url === null) return
  importing.value = true
  try {
    const result = await api.importPage({ url: String(url).trim() })
    if (!result || result.ok === false) {
      ui.toast((result && result.reason) || '导入失败', 'error')
      return
    }
    // 导入成功后同样摆到画布：用户的目的是"看见它"，不是"在列表里多一条"
    const id = projectId()
    if (id) {
      const placed = await window.api.canvas.addArtifact({
        projectId: id,
        artifactId: result.artifact.id,
        name: result.artifact.title
      })
      if (placed && placed.ok !== false) {
        applyLocal(placed.doc)
        canUndo.value = !!placed.canUndo
        canRedo.value = !!placed.canRedo
        selectedIds.value = new Set([placed.node.id])
      }
    }
    const warn = result.warnings && result.warnings.length ? `（${result.warnings[0]}）` : ''
    ui.toast(`已导入「${result.artifact.title}」${warn}`, 'success')
    void refreshArtifact(result.artifact.id)
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  } finally {
    importing.value = false
  }
}

async function createArtifact(provided = {}) {
  const title = provided.title || window.prompt('草图标题', '新草图')
  if (title === null) return
  const html =
    provided.html ||
    `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#fff;color:#0f172a}
  main{min-height:100vh;display:grid;place-items:center;padding:48px;text-align:center}
  h1{font-size:36px;margin:0 0 12px}
  p{color:#64748b;margin:0}
</style></head>
<body><main><div><h1>${title}</h1><p>这是画布外的静态草图，不依赖任何项目。</p></div></main></body></html>`
  const created = await window.api.artifact.create({ title, html, width: 1280, height: 900 })
  if (!created || created.ok === false) {
    ui.toast((created && created.reason) || '创建草图失败', 'error')
    return
  }
  artifactCache[created.artifact.id] = { ...created.artifact, html }
  const id = projectId()
  if (!id) return
  const result = await window.api.canvas.addArtifact({
    projectId: id,
    artifactId: created.artifact.id,
    name: created.artifact.title
  })
  if (!result || result.ok === false) {
    ui.toast((result && result.reason) || '放到画布失败', 'error')
    return
  }
  applyLocal(result.doc)
  canUndo.value = !!result.canUndo
  canRedo.value = !!result.canRedo
  selectedIds.value = new Set([result.node.id])
}

/**
 * 导出草图为本机可离线打开的单文件 HTML。
 * 隐私命中先让用户确认（列出命中项，不暴露原文），确认后带 allowSensitive 重试；
 * 系统保存对话框由主进程弹，渲染层只负责"选哪张草图、要不要强制"。
 */
const exportingArtifact = ref('')

/**
 * 导出草图：html / png / pdf。
 * 三种格式共用同一个隐私闸——位图同样会把本机路径画进去，不能只在 HTML 上查。
 */
async function exportArtifact(node, format = 'html') {
  const artifactId = node && node.content && node.content.artifactId
  if (!artifactId || exportingArtifact.value) return
  const api = window.api && window.api.artifact
  if (!api || !api.exportHtml) {
    ui.toast('当前环境不支持导出草图', 'error')
    return
  }
  exportingArtifact.value = `${artifactId}:${format}`
  const suffix = format === 'html' ? 'html' : format
  try {
    let result = await api.exportHtml({ id: artifactId, format })
    if (result && result.ok === false && Array.isArray(result.privacy) && result.privacy.length) {
      const lines = result.privacy
        .slice(0, 3)
        .map((issue) => `· ${issue.source} 第 ${issue.line} 行：${issue.label || issue.rule}`)
      const confirmed = window.confirm(
        `这份草图里发现了本机信息或凭据：\n${lines.join('\n')}\n\n导出件会被别人直接打开，仍要继续吗？`
      )
      if (!confirmed) return
      result = await api.exportHtml({ id: artifactId, format, allowSensitive: true })
    }
    if (!result || result.ok === false) {
      if (result && result.canceled) return
      ui.toast((result && result.reason) || '导出失败', 'error')
      return
    }
    ui.toast(`已导出 ${suffix.toUpperCase()}：${result.path}`, 'success')
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  } finally {
    exportingArtifact.value = ''
  }
}

// 缩略图：草图未渲染（或渲染失败）时先显示一张静态图，避免整块空白
const thumbnailCache = reactive({}) // artifactId -> dataUrl

async function ensureThumbnail(artifactId) {
  if (!artifactId || thumbnailCache[artifactId]) return thumbnailCache[artifactId] || null
  const api = window.api && window.api.artifact
  if (!api || !api.thumbnail) return null
  try {
    const result = await api.thumbnail({ id: artifactId })
    if (result && result.ok && result.dataUrl) thumbnailCache[artifactId] = result.dataUrl
    return thumbnailCache[artifactId] || null
  } catch {
    return null
  }
}

// ---- 草源码编辑面板：双击草图打开，保存走 artifact:set（带版本校验） ----
const editor = reactive({
  open: false,
  artifactId: '',
  title: '',
  html: '',
  updatedAt: '',
  loading: false,
  saving: false,
  error: '',
  stale: false
})

// ---- 草图素材：只收图片与字体，落进 artifact 自己的 assets/ ----
const editorAssets = ref([])
const assetBusy = ref(false)

async function loadEditorAssets() {
  const api = window.api && window.api.artifact
  if (!api || !api.listAssets || !editor.artifactId) {
    editorAssets.value = []
    return
  }
  try {
    const result = await api.listAssets(editor.artifactId)
    editorAssets.value = result && result.ok ? result.assets : []
  } catch {
    editorAssets.value = []
  }
}

/** 选文件 → 转 data URL → 交给主进程按字节校验后落盘。 */
async function pickAsset() {
  if (assetBusy.value || !editor.artifactId) return
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.woff,.woff2,.ttf,.otf'
  input.multiple = true
  input.onchange = async () => {
    const files = [...(input.files || [])]
    if (!files.length) return
    const api = window.api && window.api.artifact
    if (!api || !api.addAsset) return
    assetBusy.value = true
    try {
      for (const file of files) {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(new Error('读取文件失败'))
          reader.readAsDataURL(file)
        })
        const result = await api.addAsset({
          id: editor.artifactId,
          dataUrl,
          name: file.name
        })
        if (!result || result.ok === false) {
          ui.toast(`${file.name}：${(result && result.reason) || '上传失败'}`, 'error')
          continue
        }
        ui.toast(`已添加 ${result.relative}`, 'success')
      }
      await loadEditorAssets()
    } catch (error) {
      ui.toast(String((error && error.message) || error), 'error')
    } finally {
      assetBusy.value = false
    }
  }
  input.click()
}

/** 把引用插到光标处：直接写进 HTML 比让用户手敲路径可靠。 */
function insertAssetRef(name) {
  const snippet = `assets/${name}`
  editor.html = `${editor.html}
<!-- ${snippet} -->
`
  ui.toast(`已插入 ${snippet} 的引用注释，按需改成 src/href`, 'success')
}

async function removeEditorAsset(name) {
  const api = window.api && window.api.artifact
  if (!api || !api.removeAsset || !editor.artifactId) return
  const ok = await ui.confirm({
    title: '删除素材？',
    message: `将从草图目录移除 ${name}。如果页面还在引用它，渲染与导出都会缺这块资源。`,
    confirmText: '删除',
    danger: true
  })
  if (!ok) return
  const result = await api.removeAsset({ id: editor.artifactId, name })
  if (!result || result.ok === false) {
    ui.toast((result && result.reason) || '删除失败', 'error')
    return
  }
  await loadEditorAssets()
}

/**
 * 打开编辑面板。
 * 这里读的是**磁盘上的源码**（`artifact:read`），不是画布用的内联版本——
 * 编辑的对象必须是用户写的那份，否则一保存就会把 data URI 写回文件。
 */
async function openArtifactEditor(node) {
  const artifactId = node && node.content && node.content.artifactId
  if (!artifactId) return
  const api = window.api && window.api.artifact
  if (!api || !api.read) return
  editor.open = true
  editor.loading = true
  editor.error = ''
  editor.stale = false
  editor.artifactId = artifactId
  try {
    const result = await api.read(artifactId)
    if (!result || result.ok === false) {
      editor.error = (result && result.reason) || '读取草图失败'
      return
    }
    editor.title = result.artifact.title
    editor.html = result.artifact.html
    editor.updatedAt = result.artifact.updatedAt
    void loadEditorAssets()
  } catch (error) {
    editor.error = String((error && error.message) || error)
  } finally {
    editor.loading = false
  }
}

/**
 * 版本冲突时重新载入：用户点了「重新载入」就意味着"以磁盘这份为准"。
 * 不自动重载——那会把用户正在编辑的内容直接冲掉。
 */
async function reloadArtifactSource() {
  const artifactId = editor.artifactId
  if (!artifactId) return
  editor.stale = false
  editor.error = ''
  await openArtifactEditor({ content: { artifactId } })
}

function closeArtifactEditor() {
  editor.open = false
  editor.error = ''
  editor.stale = false
}

/**
 * 保存。必须带 `expectedUpdatedAt`：面板开着的时候 Agent 可能改过同一份草图，
 * 带着旧版本写回去会把它的改动冲掉。
 */
async function saveArtifactSource() {
  if (editor.saving || !editor.artifactId) return
  const api = window.api && window.api.artifact
  if (!api || !api.set) return
  editor.saving = true
  editor.error = ''
  editor.stale = false
  try {
    const result = await api.set({
      id: editor.artifactId,
      html: editor.html,
      title: editor.title,
      expectedUpdatedAt: editor.updatedAt
    })
    if (result && result.ok === false) {
      editor.stale = result.stale === true
      editor.error = result.reason || '保存失败'
      return
    }
    editor.updatedAt = result.artifact.updatedAt
    ui.toast('草图已保存', 'success')
    closeArtifactEditor()
  } catch (error) {
    editor.error = String((error && error.message) || error)
  } finally {
    editor.saving = false
  }
}

// 图片节点：字节留在主进程，渲染层按 imageId 取 data URL
const imageCache = reactive({}) // imageId -> dataUrl

async function ensureImage(imageId) {
  if (!imageId || imageCache[imageId]) return imageCache[imageId] || null
  const id = projectId()
  if (!id || !window.api || !window.api.canvas || !window.api.canvas.readImage) return null
  try {
    const result = await window.api.canvas.readImage({ projectId: id, imageId })
    if (result && result.ok) imageCache[imageId] = result.dataUrl
    return imageCache[imageId] || null
  } catch {
    return null
  }
}

async function insertImageFiles(files, point) {
  const id = projectId()
  if (!id || !files || !files.length) return
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(new Error('读取图片失败'))
      reader.readAsDataURL(file)
    })
    // 先测量原始尺寸，主进程据此等比缩放
    const size = await new Promise((resolve) => {
      const image = new Image()
      image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight })
      image.onerror = () => resolve({ width: 640, height: 640 })
      image.src = dataUrl
    })
    const result = await window.api.canvas.addImage({
      projectId: id,
      dataUrl,
      name: file.name,
      width: size.width,
      height: size.height,
      ...(point ? { x: point.x, y: point.y } : {})
    })
    if (!result || result.ok === false) {
      errorText.value = (result && (result.reason || result.reason)) || '插入图片失败'
      continue
    }
    applyLocal(result.doc)
    canUndo.value = !!result.canUndo
    canRedo.value = !!result.canRedo
  }
}

async function pickImage() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/png,image/jpeg,image/webp,image/gif'
  input.multiple = true
  input.onchange = () => {
    if (input.files && input.files.length) void insertImageFiles([...input.files])
  }
  input.click()
}

function onSurfaceDrop(event) {
  const files = [...(event.dataTransfer ? event.dataTransfer.files : [])]
  const images = files.filter((file) => file.type.startsWith('image/'))
  if (!images.length) return
  event.preventDefault()
  event.stopPropagation()
  // 落点换算成画布坐标（扣除容器原点与相机）
  const camera = getViewport()
  const rect = surface.value ? surface.value.getBoundingClientRect() : { left: 0, top: 0 }
  const point = {
    x: Math.round((event.clientX - rect.left - camera.x) / camera.zoom),
    y: Math.round((event.clientY - rect.top - camera.y) / camera.zoom)
  }
  void insertImageFiles(images, point)
}

// ---- 本地预览（P4）：为当前项目启动 dev server，帧默认指向它 ----
const preview = reactive({ state: 'stopped', url: null, port: null, error: null, logs: [] })

async function refreshPreview() {
  const id = projectId()
  if (!id || !window.api || !window.api.canvas || !window.api.canvas.previewState) return
  try {
    Object.assign(preview, await window.api.canvas.previewState(id))
  } catch (error) {
    preview.error = String((error && error.message) || error)
  }
}

async function startPreview() {
  const id = projectId()
  if (!id) return
  preview.state = 'starting'
  preview.error = null
  try {
    const result = await window.api.canvas.startPreview(id)
    if (result && result.ok === false) {
      preview.state = result.state || 'failed'
      preview.error = result.reason || '预览启动失败'
      preview.logs = result.logs || []
      ui.toast(preview.error, 'error')
      return
    }
    Object.assign(preview, {
      state: result.state || 'running',
      url: result.url,
      port: result.port,
      error: null,
      logs: result.logs || []
    })
    ui.toast(`预览已启动：${result.url}`, 'success')
  } catch (error) {
    preview.state = 'failed'
    preview.error = String((error && error.message) || error)
    ui.toast(preview.error, 'error')
  }
}

async function stopPreview() {
  const id = projectId()
  if (!id) return
  try {
    const result = await window.api.canvas.stopPreview(id)
    Object.assign(preview, { state: 'stopped', url: null, error: null })
    if (result && result.logs) preview.logs = result.logs
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  }
}

/** 新建帧默认指向运行中的预览；没有预览时退回手填地址。 */
async function addFrameFromPreview() {
  if (preview.state === 'running' && preview.url) return addFrame(preview.url)
  if (preview.state === 'stopped') {
    await startPreview()
    if (preview.url) return addFrame(preview.url)
  }
  // 预览没起来（没有 dev 脚本 / 启动失败）时退回手填地址：
  // 直接 return 会让按钮看起来"点了没反应"，这是之前 E2E 抓到的真实缺陷。
  return addFrame()
}

// ---- 帧运行时（P3）：把当前页可见的帧同步成原生 WebContentsView ----
// 视图按「未缩放尺寸 × 相机缩放」定位；页面自身按未缩放尺寸布局，再整体缩放。
const frameStates = reactive({}) // nodeId -> { loaded, url, title }
let syncTimer = null

function flowToScreen(box, camera) {
  const rect = surface.value ? surface.value.getBoundingClientRect() : null
  if (!rect) return null
  return {
    x: Math.round(rect.left + box.x * camera.zoom + camera.x),
    y: Math.round(rect.top + box.y * camera.zoom + camera.y),
    width: Math.round(box.width * camera.zoom),
    height: Math.round(box.height * camera.zoom)
  }
}

function framesOnPage() {
  const camera = getViewport()
  const rect = surface.value ? surface.value.getBoundingClientRect() : null
  if (!rect) return []
  const list = []
  for (const node of pageNodes.value) {
    if (node.kind !== 'browser') continue
    const screen = flowToScreen(node, camera)
    if (!screen) continue
    // 屏幕外或缩到看不见时不挂载，省内存与绘制
    const visible =
      screen.width >= 24 &&
      screen.height >= 24 &&
      screen.x + screen.width > rect.left &&
      screen.x < rect.right &&
      screen.y + screen.height > rect.top &&
      screen.y < rect.bottom
    list.push({
      nodeId: node.id,
      url: node.content.homeUrl,
      x: screen.x,
      y: screen.y,
      width: screen.width,
      height: screen.height,
      zoom: camera.zoom,
      visible
    })
  }
  return list
}

function syncFrames() {
  const id = projectId()
  if (!id || !window.api || !window.api.canvas || !window.api.canvas.syncFrames) return
  syncedProjectId = id
  void window.api.canvas
    .syncFrames({ projectId: id, frames: framesOnPage() })
    .then((result) => {
      if (result && result.ok === false && result.reason) errorText.value = result.reason
    })
    .catch((error) => {
      errorText.value = String((error && error.message) || error)
    })
}

/**
 * 帧同步节流：原生视图改 bounds 是跨进程调用，跟手但别太密。
 * - 平移/缩放中最多 30fps（33ms）；
 * - 空闲后补一帧，保证最终位置精确（不会停在中间帧）。
 */
const SYNC_MIN_INTERVAL_MS = 33
let lastSyncAt = 0
let trailingTimer = null

function scheduleFrameSync({ immediate = false } = {}) {
  if (immediate) {
    if (syncTimer) cancelAnimationFrame(syncTimer)
    if (trailingTimer) clearTimeout(trailingTimer)
    if (trailingTimer) clearTimeout(trailingTimer)
    syncTimer = null
    trailingTimer = null
    lastSyncAt = Date.now()
    syncFrames()
    return
  }
  const elapsed = Date.now() - lastSyncAt
  if (elapsed >= SYNC_MIN_INTERVAL_MS) {
    if (syncTimer) return
    syncTimer = requestAnimationFrame(() => {
      syncTimer = null
      lastSyncAt = Date.now()
      syncFrames()
    })
    return
  }
  // 还没到下一帧时间窗：记一个尾帧，窗口结束时对齐到最终位置
  if (trailingTimer) return
  trailingTimer = setTimeout(() => {
    trailingTimer = null
    lastSyncAt = Date.now()
    syncFrames()
  }, SYNC_MIN_INTERVAL_MS - elapsed)
}

/**
 * 真正释放本项目的帧视图：只在关闭画布标签、切换项目时调用。
 * 普通切页/平移只隐藏，视图保留着滚动位置与页面状态。
 *
 * 必须先作废挂起的同步：节流会让"上一帧的同步"最多推迟 33ms，
 * 若它在 release 之后落地，会把刚销毁的视图又挂回来（表现为"关了还在"）。
 */
function releaseFrames(projectIdArg) {
  const id = projectIdArg || projectId()
  if (!id || !window.api || !window.api.canvas || !window.api.canvas.syncFrames) return
  if (syncTimer) {
    cancelAnimationFrame(syncTimer)
    syncTimer = null
  }
  if (trailingTimer) {
    clearTimeout(trailingTimer)
    trailingTimer = null
  }
  void window.api.canvas.syncFrames({ projectId: id, frames: [], release: true }).catch(() => {})
}

/** 不可见但仍要同步：告诉主进程"这些帧还在，只是先别显示"。 */
function hideFrames() {
  const id = projectId()
  if (!id || !window.api || !window.api.canvas || !window.api.canvas.syncFrames) return
  void window.api.canvas
    .syncFrames({ projectId: id, frames: framesOnPage(), visible: false })
    .catch(() => {})
}

function onPaneReady(instance) {
  onFlowInit(instance)
  if (view.camera && (view.camera.x || view.camera.y || view.camera.zoom !== 1)) {
    setViewport(view.camera, { duration: 0 })
  } else {
    void fitView({ padding: 0.16, duration: 0 })
  }
}

function measureFitScale() {
  const box = surface.value
  if (!box) return
  const rect = box.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const scale = Math.min(1, Math.max(0.4, rect.width / 1200))
  fitScale.value = scale
}

let observer = null

onMounted(async () => {
  await projects.load()
  await load()
  await nextTick()
  measureFitScale()
  if (typeof ResizeObserver !== 'undefined' && surface.value) {
    observer = new ResizeObserver(() => {
      measureFitScale()
      scheduleFrameSync()
    })
    observer.observe(surface.value)
  }
  // 窗口尺寸变化（侧栏折叠、最大化）也要重新对位
  window.addEventListener('resize', scheduleFrameSync)
  // 帧事件：加载完成/失败/崩溃只更新徽标，不改文档
  if (window.api && window.api.on) {
    offFrameEvent = window.api.on('canvas:frame-event', (event) => {
      if (!event || event.projectId !== projectId()) return
      frameStates[event.nodeId] = {
        loaded: event.type === 'loaded' || event.type === 'navigated',
        url: event.url,
        title: event.title,
        type: event.type
      }
    })
    // 主进程写入（Agent 工具、另一处 UI）后重读文档，避免界面与 SQLite 分叉
    offArtifact = window.api.on('artifact:changed', (event) => {
      if (!event || !event.id) return
      // 本组件正在引用的草图才需要刷新
      const referenced = pageNodes.value.some(
        (node) => node.kind === 'artifact' && node.content.artifactId === event.id
      )
      if (!referenced) return
      void refreshArtifact(event.id).then(() => scheduleFrameSync())
    })
    offPreview = window.api.on('canvas:preview', (event) => {
      if (!event || event.projectId !== projectId()) return
      if (event.state) preview.state = event.state
      if (event.url !== undefined) preview.url = event.url
      if (event.error !== undefined) preview.error = event.error
      if (event.logs) preview.logs = event.logs
      if (event.lines) preview.logs = [...preview.logs, ...event.lines].slice(-40)
    })
    offCanvasUpdated = window.api.on('canvas:updated', (event) => {
      if (!event || event.projectId !== projectId()) return
      void load().then(() => scheduleFrameSync())
    })
  }
  // 主窗口切到别的视图时画布只是被 v-if 移出，原生视图不会自己消失：
  // 用 document 可见性兜底，避免帧盖在聊天/设置页上。
  document.addEventListener('visibilitychange', onVisibilityChange)
  // 框选入口挂在 window：画布容器上的 pointerdown 会被 `.vue-flow__pane` 先处理
  window.addEventListener('pointerdown', onMarqueeStart, true)
  window.addEventListener('blur', onVisibilityChange)
  window.addEventListener('keydown', onKeydown)
  await refreshPreview()
  await nextTick()
  scheduleFrameSync()
})

function onVisibilityChange() {
  if (document.hidden) hideFrames()
  else scheduleFrameSync()
}

let offFrameEvent = null
let offCanvasUpdated = null
let offPreview = null
let offArtifact = null

onBeforeUnmount(() => {
  if (observer) observer.disconnect()
  if (saveTimer.value) clearTimeout(saveTimer.value)
  if (syncTimer) cancelAnimationFrame(syncTimer)
  if (trailingTimer) clearTimeout(trailingTimer)
  window.removeEventListener('resize', scheduleFrameSync)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pointerdown', onMarqueeStart, true)
  detachMarquee()
  window.removeEventListener('blur', onVisibilityChange)
  window.removeEventListener('keydown', onKeydown)
  if (offFrameEvent) offFrameEvent()
  if (offCanvasUpdated) offCanvasUpdated()
  if (offPreview) offPreview()
  if (offArtifact) offArtifact()
  releaseFrames()
})

let syncedProjectId = null

watch(
  () => (project.value && project.value.id) || '',
  () => {
    selectedIds.value = new Set()
    view.currentPageId = null
    for (const key of Object.keys(frameStates)) delete frameStates[key]
    flowKey.value += 1
    // 上一个项目的视图要按"上一个项目 id"释放，不能拿新 id 去查。
    releaseFrames(syncedProjectId)
    syncedProjectId = project.value ? project.value.id : null
    void load().then(() => scheduleFrameSync())
  }
)
</script>

<template>
  <div class="h-full flex flex-col bg-surface" data-testid="design-canvas">
    <header
      class="flex items-center gap-2 px-3 py-2 border-b border-line-subtle bg-surface shrink-0"
      data-testid="design-canvas-toolbar"
    >
      <span class="text-sm font-semibold text-ink-primary shrink-0">设计画布</span>
      <select
        v-if="projects.projects.length"
        class="text-xs text-ink-muted bg-transparent border border-line-subtle rounded-lg px-1.5 py-1 max-w-[180px]"
        data-testid="design-canvas-project"
        :value="project ? project.id : ''"
        @change="chooseProject"
      >
        <option v-for="item in projects.projects" :key="item.id" :value="item.id">
          {{ item.name }}
        </option>
      </select>
      <template v-else>
        <span class="text-xs text-ink-muted truncate min-w-0 flex-1">
          还没有项目：画布需要一个工作目录来起预览
        </span>
        <button
          class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle shrink-0"
          data-testid="design-canvas-add-project"
          @click="addProject"
        >
          添加项目
        </button>
      </template>
      <span v-if="projects.projects.length" class="flex-1" />

      <button
        v-if="preview.state !== 'running'"
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-preview-start"
        :disabled="!project || preview.state === 'starting'"
        @click="startPreview"
      >
        {{ preview.state === 'starting' ? '启动中…' : '启动预览' }}
      </button>
      <button
        v-else
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle"
        data-testid="design-canvas-preview-stop"
        @click="stopPreview"
      >
        停止预览
      </button>
      <span
        v-if="preview.state === 'running'"
        class="px-2 py-1 rounded-md bg-ok/10 text-[11px] text-ok shrink-0 max-w-[200px] truncate"
        data-testid="design-canvas-preview-url"
        :title="preview.url"
      >
        {{ preview.url }}
      </span>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-add-frame"
        :disabled="!project || busy"
        @click="addFrameFromPreview"
      >
        新建帧
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-add-text"
        :disabled="!project || busy"
        @click="addText"
      >
        文本
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-add-image"
        :disabled="!project || busy"
        @click="pickImage"
      >
        图片
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-duplicate"
        :disabled="selectionCount === 0"
        @click="duplicateSelection"
      >
        复制
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-remove"
        :disabled="selectionCount === 0"
        @click="removeSelection"
      >
        删除
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-rename"
        :disabled="selectionCount !== 1"
        @click="beginRename"
      >
        重命名
      </button>
      <span class="w-px h-4 bg-line-subtle mx-1" />
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        title="置于顶层"
        data-testid="design-canvas-front"
        :disabled="selectionCount === 0"
        @click="stackSelection('front')"
      >
        置顶
      </button>
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        title="置于底层"
        data-testid="design-canvas-back"
        :disabled="selectionCount === 0"
        @click="stackSelection('back')"
      >
        置底
      </button>
      <span class="w-px h-4 bg-line-subtle mx-1" />
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-undo"
        :disabled="!canUndo"
        @click="undo"
      >
        撤销
      </button>
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        data-testid="design-canvas-redo"
        :disabled="!canRedo"
        @click="redo"
      >
        重做
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        title="新建一份不依赖项目的静态草图"
        data-testid="design-canvas-add-artifact"
        :disabled="!project || busy"
        @click="createArtifact()"
      >
        草图
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        title="抓取本机 dev server 的页面，转成静态草图（会剥离脚本）"
        data-testid="design-canvas-import"
        :disabled="!project || busy || importing"
        @click="importArtifact"
      >
        {{ importing ? '导入中…' : '导入页面' }}
      </button>
      <button
        class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
        title="画一块底板，把相关帧圈在一起"
        data-testid="design-canvas-add-section"
        :disabled="!project || busy"
        @click="addSectionDialog"
      >
        分区
      </button>
      <div class="relative">
        <button
          class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
          data-testid="design-canvas-device"
          :disabled="selectionCount === 0"
          @click="deviceMenuOpen = !deviceMenuOpen"
        >
          {{ activePresetId ? DEVICE_PRESETS.find((p) => p.id === activePresetId).label : '尺寸' }}
        </button>
        <div
          v-if="deviceMenuOpen"
          class="absolute right-0 top-full mt-1 z-50 w-44 py-1 rounded-xl border border-line-subtle bg-surface shadow-lg"
          data-testid="design-canvas-device-menu"
        >
          <button
            v-for="preset in DEVICE_PRESETS"
            :key="preset.id"
            class="w-full px-3 py-1.5 text-left text-xs hover:bg-subtle"
            :class="preset.id === activePresetId ? 'text-ink-primary' : 'text-ink-secondary'"
            :data-testid="`design-canvas-device-${preset.id}`"
            @click="applyPreset(preset)"
          >
            {{ preset.label }} · {{ preset.width }}×{{ preset.height }}
          </button>
        </div>
      </div>
      <div class="relative">
        <button
          class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40"
          data-testid="design-canvas-export"
          :disabled="exporting"
          @click="exportMenuOpen = !exportMenuOpen"
        >
          {{ exporting ? '导出中…' : '导出' }}
        </button>
        <div
          v-if="exportMenuOpen"
          class="absolute right-0 top-full mt-1 z-50 w-36 py-1 rounded-xl border border-line-subtle bg-surface shadow-lg"
          data-testid="design-canvas-export-menu"
        >
          <button
            class="w-full px-3 py-1.5 text-left text-xs text-ink-secondary hover:bg-subtle"
            data-testid="design-canvas-export-png"
            @click="exportAndClose('png')"
          >
            导出 PNG
          </button>
          <button
            class="w-full px-3 py-1.5 text-left text-xs text-ink-secondary hover:bg-subtle"
            data-testid="design-canvas-export-pdf"
            @click="exportAndClose('pdf')"
          >
            导出 PDF（当前页）
          </button>
          <button
            class="w-full px-3 py-1.5 text-left text-xs text-ink-secondary hover:bg-subtle"
            data-testid="design-canvas-export-pdf-all"
            @click="exportAndClose('pdf', { allPages: true })"
          >
            导出 PDF（全部页）
          </button>
        </div>
      </div>
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle"
        :class="{ 'bg-subtle text-ink-primary': selectionMode }"
        title="开启后拖拽空白处是框选（默认拖拽是平移画布）"
        data-testid="design-canvas-marquee-toggle"
        @click="selectionMode = !selectionMode"
      >
        {{ selectionMode ? '框选中' : '框选' }}
      </button>
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle tabular-nums"
        title="点击恢复 100%"
        data-testid="design-canvas-zoom"
        @click="resetZoom()"
      >
        {{ zoomPercent }}%
      </button>
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle"
        :class="{ 'bg-subtle text-ink-primary': minimapOpen }"
        data-testid="design-canvas-minimap-toggle"
        @click="minimapOpen = !minimapOpen"
      >
        小地图
      </button>
      <button
        class="px-2 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-subtle"
        data-testid="design-canvas-fit"
        @click="fitView({ padding: 0.16, duration: 220 })"
      >
        适应视图
      </button>
    </header>

    <nav
      class="flex items-center gap-1 px-3 py-1.5 border-b border-line-subtle bg-surface shrink-0 overflow-x-auto"
      data-testid="design-canvas-pages"
    >
      <button
        v-for="page in pages"
        :key="page.id"
        class="px-2.5 py-1 rounded-lg text-xs whitespace-nowrap"
        :class="
          page.id === currentPageId
            ? 'bg-subtle text-ink-primary'
            : 'text-ink-muted hover:bg-subtle'
        "
        :data-testid="`design-canvas-page-${page.id}`"
        @click="switchPage(page.id)"
      >
        {{ page.name.trim() === '---' ? '——' : page.name }}
      </button>
      <button
        class="px-2 py-1 rounded-lg text-xs text-ink-muted hover:bg-subtle"
        data-testid="design-canvas-page-add"
        @click="addPage"
      >
        + 页面
      </button>
      <span class="flex-1" />
      <button
        class="px-2 py-1 rounded-lg text-xs text-ink-muted hover:bg-subtle"
        data-testid="design-canvas-page-rename"
        @click="renamePage"
      >
        重命名
      </button>
      <button
        class="px-2 py-1 rounded-lg text-xs text-ink-muted hover:bg-subtle"
        data-testid="design-canvas-page-remove"
        @click="removePage"
      >
        删除页
      </button>
    </nav>

    <div
      ref="surface"
      class="flex-1 min-h-0 relative"
      data-testid="design-canvas-surface"
      @dragover.prevent
      @drop="onSurfaceDrop"
      @wheel.capture="onSurfaceWheel"
    >
      <VueFlow
        :key="flowKey"
        id="design-canvas"
        :nodes="nodes"
        :edges="edges"
        :min-zoom="0.05"
        :max-zoom="2"
        :snap-to-grid="false"
        :delete-key-code="null"
        :nodes-draggable="true"
        :nodes-connectable="false"
        :zoom-on-double-click="false"
        :selection-mode="'partial'"
        attribution-position="bottom-right"
        @node-drag-stop="onNodeDragStop"
        @node-drag-start="onNodeDragStart"
        @node-drag="onNodeDrag"
        @move-end="onViewportChange"
        @node-drag-stop.capture="scheduleFrameSync({ immediate: true })"
        @selection-change="onSelectionChange"
        @move="onViewportMove"
        @init="onPaneReady"
      >
        <Background variant="dots" :gap="24" :size="1" />
        <Controls position="bottom-left" :show-interactive="false" />
        <MiniMap
          v-if="minimapOpen"
          position="bottom-right"
          pannable
          zoomable
          :node-color="minimapColor"
          data-testid="design-canvas-minimap"
        />

        <template #node-canvas="nodeProps">
          <div
            class="relative w-full h-full rounded-lg overflow-hidden border bg-surface"
            :class="nodeProps.selected ? 'border-accent' : 'border-line-subtle'"
            :data-testid="`design-canvas-node-${nodeProps.id}`"
          >
            <!-- 缩放把手：只对选中的帧/文本显示 -->
            <NodeResizer
              v-if="
                selectedIds.has(nodeProps.id) &&
                (nodeProps.data.node.kind === 'browser' || nodeProps.data.node.kind === 'text')
              "
              :min-width="MIN_SIZE.width"
              :min-height="MIN_SIZE.height"
              :max-width="MAX_SIZE.width"
              :max-height="MAX_SIZE.height"
              :is-visible="true"
              color="#6366f1"
              @resize-end="onResizeEnd"
            />
            <div v-if="nodeProps.data.node.kind === 'browser'" class="w-full h-full flex flex-col">
              <div
                class="flex items-center gap-1 px-1.5 py-1 border-b border-line-subtle bg-subtle shrink-0"
              >
                <UiIcon
                  :name="
                    frameStates[nodeProps.id] && frameStates[nodeProps.id].loaded
                      ? 'globe'
                      : 'refresh'
                  "
                  :size="12"
                  class="text-ink-muted shrink-0"
                />
                <input
                  v-if="renamingId === nodeProps.id"
                  ref="renameInput"
                  v-model="renameDraft"
                  class="min-w-0 flex-1 px-1 py-0 text-[11px] bg-surface border border-accent rounded outline-none"
                  data-testid="design-canvas-rename-input"
                  @keydown.enter.prevent="commitRename"
                  @keydown.esc.prevent="cancelRename"
                  @blur="commitRename"
                  @click.stop
                />
                <span v-else class="text-[11px] text-ink-secondary truncate min-w-0 flex-1">{{
                  nodeProps.data.node.name
                }}</span>
                <!-- 帧动作：与浏览器工具栏同语义，只作用于这一个帧 -->
                <button
                  class="w-5 h-5 grid place-items-center rounded text-ink-muted hover:bg-surface disabled:opacity-40"
                  title="后退"
                  :data-testid="`canvas-frame-back-${nodeProps.id}`"
                  :disabled="!!frameBusy[nodeProps.id]"
                  @click.stop="backFrame(nodeProps.id)"
                >
                  <UiIcon name="chevronLeft" :size="12" />
                </button>
                <button
                  class="w-5 h-5 grid place-items-center rounded text-ink-muted hover:bg-surface disabled:opacity-40"
                  :class="{ 'animate-spin': frameBusy[nodeProps.id] === 'reload' }"
                  title="刷新"
                  :data-testid="`canvas-frame-reload-${nodeProps.id}`"
                  :disabled="!!frameBusy[nodeProps.id]"
                  @click.stop="reloadFrame(nodeProps.id)"
                >
                  <UiIcon name="refresh" :size="12" />
                </button>
                <button
                  class="w-5 h-5 grid place-items-center rounded text-ink-muted hover:bg-surface disabled:opacity-40"
                  title="前进"
                  :data-testid="`canvas-frame-forward-${nodeProps.id}`"
                  :disabled="!!frameBusy[nodeProps.id]"
                  @click.stop="forwardFrame(nodeProps.id)"
                >
                  <UiIcon name="chevronRight" :size="12" />
                </button>
                <button
                  class="px-1.5 h-5 rounded text-[10px] text-ink-muted hover:bg-surface disabled:opacity-40"
                  :class="{ 'bg-surface text-ink-primary': frameBusy[nodeProps.id] === 'pick' }"
                  title="在帧里选一个元素，作为上下文送进对话"
                  :data-testid="`canvas-frame-pick-${nodeProps.id}`"
                  :disabled="!!frameBusy[nodeProps.id]"
                  @click.stop="pickElementIntoChat(nodeProps.id)"
                >
                  {{ frameBusy[nodeProps.id] === 'pick' ? '选取中…' : '选元素' }}
                </button>
              </div>
              <div class="relative flex-1 min-h-0">
                <div class="absolute inset-0 grid place-items-center px-3 text-center">
                  <div>
                    <div class="text-xs text-ink-secondary">
                      {{
                        frameStates[nodeProps.id] && frameStates[nodeProps.id].loaded
                          ? '已连接预览'
                          : '等待预览'
                      }}
                    </div>
                    <div class="mt-1 text-[11px] text-ink-muted break-all">
                      {{ nodeProps.data.node.content.homeUrl }}
                    </div>
                    <div class="mt-2 text-[10px] text-ink-muted">
                      原生视图覆盖此区域，随画布缩放
                    </div>
                  </div>
                </div>
                <!--
                  帧是原生 WebContentsView，会盖住 DOM：未选中时这层接收点击完成选中，
                  选中后才让指针落到原生视图上，避免"点一下没反应"。
                -->
                <div
                  v-if="!nodeProps.selected"
                  class="absolute inset-0 cursor-pointer"
                  data-testid="canvas-frame-select-shield"
                  @click.stop="selectOnly(nodeProps.id)"
                />
              </div>
            </div>
            <div
              v-else-if="nodeProps.data.node.kind === 'text'"
              class="w-full h-full p-3 overflow-hidden"
            >
              <p class="text-sm text-ink-primary whitespace-pre-wrap break-words">
                {{ nodeProps.data.node.content.text }}
              </p>
            </div>
            <div
              v-else-if="nodeProps.data.node.kind === 'image'"
              class="w-full h-full grid place-items-center overflow-hidden bg-subtle"
            >
              <img
                v-if="imageCache[nodeProps.data.node.content.imageId]"
                :src="imageCache[nodeProps.data.node.content.imageId]"
                :alt="nodeProps.data.node.content.alt || nodeProps.data.node.name"
                class="w-full h-full object-contain"
                draggable="false"
              />
              <span v-else class="text-xs text-ink-muted">{{ nodeProps.data.node.name }}</span>
            </div>
            <div
              v-else-if="nodeProps.data.node.kind === 'artifact'"
              class="w-full h-full relative overflow-hidden bg-white"
              data-testid="design-canvas-artifact"
              @dblclick.stop="openArtifactEditor(nodeProps.data.node)"
            >
              <div class="absolute inset-0 overflow-hidden">
                <iframe
                  v-if="artifactCache[nodeProps.data.node.content.artifactId]"
                  class="border-0 block"
                  sandbox=""
                  referrerpolicy="no-referrer"
                  :srcdoc="artifactCache[nodeProps.data.node.content.artifactId].html"
                  :style="artifactFrameStyle(nodeProps.data.node)"
                  :data-testid="`design-canvas-artifact-frame-${nodeProps.id}`"
                />
                <div v-else class="w-full h-full relative">
                  <!-- 首屏用缩略图占位，避免"一块空白"；真正内容到达后由 iframe 覆盖 -->
                  <img
                    v-if="thumbnailCache[nodeProps.data.node.content.artifactId]"
                    :src="thumbnailCache[nodeProps.data.node.content.artifactId]"
                    alt=""
                    class="w-full h-full object-cover object-top opacity-90"
                    :data-testid="`design-canvas-artifact-thumb-${nodeProps.id}`"
                    draggable="false"
                  />
                  <div
                    class="absolute inset-0 grid place-items-center px-4 text-center text-xs"
                    :class="
                      artifactErrors[nodeProps.data.node.content.artifactId]
                        ? 'text-bad-ink'
                        : 'text-ink-muted'
                    "
                    :data-testid="`design-canvas-artifact-error-${nodeProps.id}`"
                  >
                    {{ artifactErrors[nodeProps.data.node.content.artifactId] || '草图加载中…' }}
                  </div>
                </div>
              </div>
              <div
                v-if="!nodeProps.selected"
                class="absolute inset-0 cursor-pointer"
                data-testid="canvas-artifact-select-shield"
                @click.stop="selectOnly(nodeProps.id)"
              />
              <!-- 选中后才显示：草图的 iframe 会吃掉指针，导出入口放节点内更贴近"就导这一张"。
                   可见性跟 selectedIds（本地权威态），与尺寸徽标一致；不依赖 VueFlow 的 selected。 -->
              <div
                v-if="selectedIds.has(nodeProps.id)"
                class="absolute top-1.5 right-1.5 flex items-center gap-1"
                data-testid="canvas-artifact-toolbar"
              >
                <button
                  class="px-2 h-5 rounded bg-ink-primary/85 text-[10px] text-surface hover:bg-ink-primary disabled:opacity-50"
                  :disabled="!!exportingArtifact"
                  :data-testid="`canvas-artifact-export-${nodeProps.id}`"
                  title="导出为可离线打开的单文件 HTML"
                  @click.stop="exportArtifact(nodeProps.data.node, 'html')"
                >
                  {{
                    exportingArtifact === `${nodeProps.data.node.content.artifactId}:html`
                      ? '导出中…'
                      : 'HTML'
                  }}
                </button>
                <button
                  class="px-2 h-5 rounded bg-ink-primary/85 text-[10px] text-surface hover:bg-ink-primary disabled:opacity-50"
                  :disabled="!!exportingArtifact"
                  :data-testid="`canvas-artifact-export-png-${nodeProps.id}`"
                  title="导出 2 倍分辨率 PNG"
                  @click.stop="exportArtifact(nodeProps.data.node, 'png')"
                >
                  {{
                    exportingArtifact === `${nodeProps.data.node.content.artifactId}:png`
                      ? '导出中…'
                      : 'PNG'
                  }}
                </button>
                <button
                  class="px-2 h-5 rounded bg-ink-primary/85 text-[10px] text-surface hover:bg-ink-primary disabled:opacity-50"
                  :disabled="!!exportingArtifact"
                  :data-testid="`canvas-artifact-export-pdf-${nodeProps.id}`"
                  title="导出 PDF"
                  @click.stop="exportArtifact(nodeProps.data.node, 'pdf')"
                >
                  {{
                    exportingArtifact === `${nodeProps.data.node.content.artifactId}:pdf`
                      ? '导出中…'
                      : 'PDF'
                  }}
                </button>
              </div>
            </div>
            <div
              v-else-if="nodeProps.data.node.kind === 'section'"
              class="w-full h-full relative rounded-lg border-2 border-dashed border-line-control/60 bg-subtle/40 pointer-events-none"
              data-testid="design-canvas-section"
            >
              <span
                class="absolute -top-2.5 left-2 px-1.5 py-0.5 rounded bg-surface text-[11px] text-ink-secondary border border-line-subtle"
              >
                {{ nodeProps.data.node.name }}
              </span>
            </div>
            <div v-else class="w-full h-full grid place-items-center text-xs text-ink-muted">
              {{ nodeProps.data.node.kind }}
            </div>

            <!-- 选中时显示实际尺寸，缩放/切预设后立刻可见 -->
            <span
              v-if="selectedIds.has(nodeProps.id)"
              class="absolute left-1.5 bottom-1.5 px-1.5 py-0.5 rounded bg-ink-primary/80 text-[10px] text-surface tabular-nums pointer-events-none"
              data-testid="design-canvas-size"
            >
              {{ Math.round(nodeProps.data.node.width) }} ×
              {{ Math.round(nodeProps.data.node.height) }}
            </span>
          </div>
        </template>
      </VueFlow>

      <!-- 自绘框选：只覆盖在画布上，pointer-events 限在拖拽期间，避免挡住节点 -->
      <div
        v-if="marquee.active"
        class="absolute rounded border border-brand bg-brand/10 pointer-events-none"
        :style="marqueeStyle"
        data-testid="design-canvas-marquee"
      />

      <!-- 对齐参考线：画在画布之上；值来自屏幕坐标换算，所以跟着相机走 -->
      <template v-if="doc">
        <div
          v-if="guideLeft !== null"
          class="absolute top-0 bottom-0 pointer-events-none bg-brand/70"
          style="width: 1px"
          :style="{ left: `${guideLeft}px` }"
          data-testid="canvas-guide-x"
        />
        <div
          v-if="guideTop !== null"
          class="absolute left-0 right-0 pointer-events-none bg-brand/70"
          style="height: 1px"
          :style="{ top: `${guideTop}px` }"
          data-testid="canvas-guide-y"
        />
      </template>

      <div
        v-if="!project"
        class="absolute inset-0 grid place-items-center bg-surface/80"
        data-testid="design-canvas-no-project"
      >
        <div class="text-center">
          <div class="text-sm text-ink-primary">先选择一个项目</div>
          <div class="mt-1 text-xs text-ink-muted">
            画布按项目隔离，帧指向该项目的本地预览；先在「会话」里添加一个项目
          </div>
        </div>
      </div>

      <div
        v-else-if="isEmpty && !busy"
        class="absolute inset-0 grid place-items-center pointer-events-none"
        data-testid="design-canvas-empty"
      >
        <div class="text-center pointer-events-auto">
          <div class="text-sm text-ink-primary">这一页还是空的</div>
          <div class="mt-1 text-xs text-ink-muted">
            新建一个帧，把 {{ project.name }} 的本地页面放上来
          </div>
          <button
            class="mt-3 px-3 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle"
            data-testid="design-canvas-empty-add"
            @click="addFrame()"
          >
            新建帧
          </button>
        </div>
      </div>

      <div
        v-if="errorText || preview.error"
        class="absolute left-3 bottom-3 max-w-[60%] px-3 py-2 rounded-lg bg-bad text-bad-ink text-xs"
        data-testid="design-canvas-error"
      >
        {{ errorText || preview.error }}
      </div>

      <!-- 源码面板：双击草图打开。受控 textarea —— 保存走 artifact:set（带版本校验） -->
      <div
        v-if="editor.open"
        class="absolute inset-0 z-40 bg-ink-primary/40 grid place-items-center p-6"
        data-testid="artifact-editor"
        @click.self="closeArtifactEditor"
      >
        <div
          class="w-full max-w-3xl max-h-full flex flex-col rounded-xl border border-line-subtle bg-surface shadow-xl overflow-hidden"
        >
          <div class="flex items-center gap-2 px-4 py-2.5 border-b border-line-subtle">
            <span class="text-sm text-ink-primary truncate flex-1">编辑草图</span>
            <input
              v-model="editor.title"
              class="w-56 px-2 py-1 rounded border border-line-subtle bg-surface text-xs text-ink-primary outline-none focus:border-accent"
              data-testid="artifact-editor-title"
              placeholder="标题"
            />
            <button
              class="px-2 py-1 rounded text-xs text-ink-secondary hover:bg-subtle"
              data-testid="artifact-editor-close"
              @click="closeArtifactEditor"
            >
              关闭
            </button>
          </div>
          <div class="flex-1 min-h-0 p-3 flex flex-col gap-2">
            <textarea
              v-model="editor.html"
              class="w-full h-[40vh] resize-none font-mono text-[11px] leading-relaxed p-3 rounded-lg border border-line-subtle bg-subtle text-ink-primary outline-none focus:border-accent"
              spellcheck="false"
              data-testid="artifact-editor-source"
              :disabled="editor.loading"
            />

            <!-- 素材：上传后落进 artifacts/<id>/assets/，引用写成相对路径 -->
            <div class="rounded-lg border border-line-subtle bg-subtle px-3 py-2">
              <div class="flex items-center gap-2">
                <span class="text-[11px] text-ink-secondary">素材</span>
                <span class="text-[10px] text-ink-muted">
                  {{ editorAssets.length }} 个 · 图片与字体，单文件 ≤ 4MB
                </span>
                <span class="flex-1" />
                <button
                  class="btn-compact text-[11px] px-2 py-0.5 rounded"
                  :disabled="assetBusy || editor.loading"
                  data-testid="artifact-asset-add"
                  @click="pickAsset"
                >
                  {{ assetBusy ? '上传中…' : '添加素材' }}
                </button>
              </div>
              <div v-if="editorAssets.length" class="mt-1.5 flex flex-col gap-1">
                <div
                  v-for="asset in editorAssets"
                  :key="asset.name"
                  class="flex items-center gap-2 text-[11px]"
                  :data-testid="`artifact-asset-${asset.name}`"
                >
                  <span class="text-ink-secondary truncate flex-1">{{ asset.relative }}</span>
                  <span class="text-ink-muted tabular-nums"
                    >{{ Math.round(asset.bytes / 1024) }}KB</span
                  >
                  <button
                    class="text-ink-muted hover:text-ink-primary"
                    :data-testid="`artifact-asset-insert-${asset.name}`"
                    @click="insertAssetRef(asset.name)"
                  >
                    插入引用
                  </button>
                  <button
                    class="text-bad-ink hover:opacity-80"
                    :data-testid="`artifact-asset-remove-${asset.name}`"
                    @click="removeEditorAsset(asset.name)"
                  >
                    删除
                  </button>
                </div>
              </div>
              <p v-else class="mt-1 text-[10px] text-ink-muted m-0">
                还没有素材。添加后会在页面里以 assets/文件名 引用，导出时自动内联。
              </p>
            </div>
          </div>
          <div class="flex items-center gap-2 px-4 py-2.5 border-t border-line-subtle">
            <span
              v-if="editor.error"
              class="text-xs text-bad-ink flex-1 truncate"
              data-testid="artifact-editor-error"
            >
              {{ editor.error }}
            </span>
            <span v-else class="text-[11px] text-ink-muted flex-1">
              保存前会重新做安全与体积检查；带版本校验，不会覆盖别人的修改
            </span>
            <button
              v-if="editor.stale"
              class="px-2.5 py-1.5 rounded-lg border border-line-subtle text-xs text-ink-secondary hover:bg-subtle"
              data-testid="artifact-editor-reload"
              @click="reloadArtifactSource"
            >
              重新载入
            </button>
            <button
              class="px-3 py-1.5 rounded-lg bg-accent text-onbrand text-xs disabled:opacity-50"
              :disabled="editor.loading || editor.saving"
              data-testid="artifact-editor-save"
              @click="saveArtifactSource"
            >
              {{ editor.saving ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
