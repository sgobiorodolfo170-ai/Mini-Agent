// 设计画布内核：文档模型 + 操作归约 + 撤销/重做 + SQLite 持久化 + IPC。
// 移植自 Onlook `packages/events/src/canvas.ts` 与 `apps/studio/src/main/canvas/{document,authors}.ts`，
// 按 Mini-Agent 约定改为 CJS、无 Electron 依赖（除 IPC 注册），不引入 React/Astryx。
const crypto = require('node:crypto')

const SCHEMA_VERSION = 1
const MAX_OPS_PER_REQUEST = 200
const HISTORY_LIMIT = 200

const KINDS = new Set(['browser', 'text', 'image', 'section', 'artifact'])
const AUTHORS = new Set(['user', 'agent', 'system'])

const uid = () => crypto.randomUUID()
const now = () => Date.now()
const finite = (value) => typeof value === 'number' && Number.isFinite(value)
const pagesOf = (doc) =>
  Object.values(doc.pages).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
const nodesOf = (doc, pageId) =>
  Object.values(doc.nodes)
    .filter((node) => node.pageId === pageId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

function isDividerPage(page) {
  return page.name.trim() === '---'
}

/** 页面读取的容错口径：缺失或悬空的 pageId 归到第一页，与 Onlook 的 resolveNodePageId 一致。 */
function resolvePageId(doc, node) {
  if (doc.pages[node.pageId]) return node.pageId
  const first = pagesOf(doc)[0]
  return first ? first.id : node.pageId
}

function firstRestingPageId(doc) {
  const pages = pagesOf(doc)
  const resting = pages.find((page) => !isDividerPage(page))
  return (resting || pages[0] || {}).id || ''
}

function emptyDoc(docId) {
  const pageId = uid()
  return {
    schemaVersion: SCHEMA_VERSION,
    docId,
    revision: 0,
    pages: { [pageId]: { id: pageId, name: '画布', order: 0 } },
    nodes: {}
  }
}

function nextOrder(items) {
  return items.reduce((max, item) => Math.max(max, item.order), -1) + 1
}

/** 新节点落在当前内容包围盒右侧，列与列之间留 80px；空页从原点开始。 */
function nextPosition(doc, pageId) {
  const nodes = nodesOf(doc, pageId)
  if (nodes.length === 0) return { x: 0, y: 0 }
  const right = Math.max(...nodes.map((node) => node.x + node.width))
  const top = Math.min(...nodes.map((node) => node.y))
  return { x: Math.round(right + 80), y: Math.round(top) }
}

function overlapsOf(doc, pageId, box, ignoreId) {
  return nodesOf(doc, pageId)
    .filter((node) => node.id !== ignoreId && node.kind !== 'section')
    .filter(
      (node) =>
        box.x < node.x + node.width &&
        box.x + box.width > node.x &&
        box.y < node.y + node.height &&
        box.y + box.height > node.y
    )
    .map((node) => node.name)
}

function refusal(reason, code) {
  return { ok: false, reason, ...(code === undefined ? {} : { code }) }
}

function checkNodeShape(node) {
  if (!node || typeof node !== 'object') return '节点必须是对象'
  if (typeof node.id !== 'string' || node.id === '') return '节点缺少 id'
  if (!KINDS.has(node.kind)) return '节点类型不支持'
  if (typeof node.pageId !== 'string' || node.pageId === '') return '节点缺少 pageId'
  if (typeof node.name !== 'string') return '节点缺少名称'
  for (const field of ['x', 'y', 'width', 'height', 'order']) {
    if (!finite(node[field])) return `节点字段 ${field} 必须是有限数值`
  }
  if (node.width <= 0 || node.height <= 0) return '节点尺寸必须为正'
  if (typeof node.content !== 'object' || node.content === null) return '节点缺少 content'
  if (node.kind === 'browser' && typeof node.content.homeUrl !== 'string') return '帧缺少 homeUrl'
  if (node.kind === 'text' && typeof node.content.text !== 'string') return '文本缺少 text'
  if (node.kind === 'image' && typeof node.content.imageId !== 'string') return '图片缺少 imageId'
  if (node.kind === 'artifact') {
    if (typeof node.content.artifactId !== 'string' || node.content.artifactId === '') {
      return '草图节点缺少 artifactId'
    }
    if (typeof node.content.pagePath !== 'string' || node.content.pagePath === '') {
      return '草图节点缺少 pagePath'
    }
  }
  return null
}

/**
 * 应用单个操作。返回 { ok, doc, prior }；ok=false 时不产生任何变更。
 * prior 是撤销所需的原值快照，口径与 Onlook 的 CanvasOpPrior 相同。
 */
function applyOp(doc, op) {
  if (!op || typeof op !== 'object') return refusal('操作必须是对象')
  const draft = { ...doc, pages: { ...doc.pages }, nodes: { ...doc.nodes } }

  switch (op.type) {
    case 'create': {
      const node = op.node
      const invalid = checkNodeShape(node)
      if (invalid) return refusal(invalid)
      if (draft.nodes[node.id]) return refusal('节点 id 已存在', 'duplicate-id')
      if (!draft.pages[node.pageId]) return refusal('页面不存在', 'no-such-page')
      draft.nodes[node.id] = { ...node }
      return { ok: true, doc: draft, prior: { kind: 'none' } }
    }
    case 'duplicate': {
      const node = op.node
      const invalid = checkNodeShape(node)
      if (invalid) return refusal(invalid)
      if (draft.nodes[node.id]) return refusal('节点 id 已存在', 'duplicate-id')
      draft.nodes[node.id] = { ...node }
      return { ok: true, doc: draft, prior: { kind: 'none' } }
    }
    case 'move': {
      const node = draft.nodes[op.id]
      if (!node) return refusal('节点不存在')
      if (!finite(op.x) || !finite(op.y)) return refusal('坐标无效')
      const prior = { kind: 'node', node: { ...node } }
      draft.nodes[op.id] = { ...node, x: op.x, y: op.y }
      return { ok: true, doc: draft, prior }
    }
    case 'resize': {
      const node = draft.nodes[op.id]
      if (!node) return refusal('节点不存在')
      if (!finite(op.x) || !finite(op.y) || !finite(op.width) || !finite(op.height))
        return refusal('几何值无效')
      if (op.width <= 0 || op.height <= 0) return refusal('尺寸必须为正')
      const prior = { kind: 'node', node: { ...node } }
      const next = { ...node, x: op.x, y: op.y, width: op.width, height: op.height }
      if (node.kind === 'text' && op.wrapWidth !== undefined && op.wrapWidth !== null) {
        next.content = { ...node.content, wrapWidth: op.wrapWidth }
      }
      draft.nodes[op.id] = next
      return { ok: true, doc: draft, prior }
    }
    case 'rename': {
      const node = draft.nodes[op.id]
      if (!node) return refusal('节点不存在')
      const name = String(op.name == null ? '' : op.name).trim()
      if (!name) return refusal('名称不能为空')
      const prior = { kind: 'node', node: { ...node } }
      draft.nodes[op.id] = { ...node, name: name.slice(0, 120) }
      return { ok: true, doc: draft, prior }
    }
    case 'reorder': {
      const node = draft.nodes[op.id]
      if (!node) return refusal('节点不存在')
      if (node.kind === 'section') return refusal('分区始终在最底层')
      if (!finite(op.order)) return refusal('层级无效')
      const prior = { kind: 'node', node: { ...node } }
      draft.nodes[op.id] = { ...node, order: op.order }
      return { ok: true, doc: draft, prior }
    }
    case 'set-home-url': {
      const node = draft.nodes[op.id]
      if (!node || node.kind !== 'browser') return refusal('帧不存在')
      const url = String(op.homeUrl == null ? '' : op.homeUrl)
      if (url && !/^https?:\/\//i.test(url) && url !== 'about:blank')
        return refusal('地址必须是 http(s) 或 about:blank')
      const prior = { kind: 'node', node: { ...node } }
      const content = { ...node.content, homeUrl: url }
      if (op.pendingHomeUrl === null) delete content.pendingHomeUrl
      else if (op.pendingHomeUrl !== undefined) content.pendingHomeUrl = String(op.pendingHomeUrl)
      draft.nodes[op.id] = { ...node, content }
      return { ok: true, doc: draft, prior }
    }
    case 'set-text': {
      const node = draft.nodes[op.id]
      if (!node || node.kind !== 'text') return refusal('文本节点不存在')
      if (typeof op.text !== 'string') return refusal('文本无效')
      if (!finite(op.width) || !finite(op.height) || op.width <= 0 || op.height <= 0)
        return refusal('尺寸无效')
      const prior = { kind: 'node', node: { ...node } }
      draft.nodes[op.id] = {
        ...node,
        width: op.width,
        height: op.height,
        content: { ...node.content, text: op.text }
      }
      return { ok: true, doc: draft, prior }
    }
    case 'set-text-size': {
      const node = draft.nodes[op.id]
      if (!node || node.kind !== 'text') return refusal('文本节点不存在')
      if (!['small', 'medium', 'large'].includes(op.size)) return refusal('字号档位无效')
      if (!finite(op.width) || !finite(op.height) || op.width <= 0 || op.height <= 0)
        return refusal('尺寸无效')
      const prior = { kind: 'node', node: { ...node } }
      draft.nodes[op.id] = {
        ...node,
        width: op.width,
        height: op.height,
        content: { ...node.content, size: op.size }
      }
      return { ok: true, doc: draft, prior }
    }
    case 'set-image-alt': {
      const node = draft.nodes[op.id]
      if (!node || node.kind !== 'image') return refusal('图片节点不存在')
      const prior = { kind: 'node', node: { ...node } }
      const content = { ...node.content }
      if (String(op.alt || '') === '') delete content.alt
      else content.alt = String(op.alt).slice(0, 200)
      draft.nodes[op.id] = { ...node, content }
      return { ok: true, doc: draft, prior }
    }
    case 'remove': {
      const node = draft.nodes[op.id]
      if (!node) return refusal('节点不存在')
      delete draft.nodes[op.id]
      return { ok: true, doc: draft, prior: { kind: 'node', node: { ...node } } }
    }
    case 'create-page': {
      const page = op.page
      if (!page || typeof page.id !== 'string' || page.id === '') return refusal('页面缺少 id')
      if (!draft.pages[page.id]) {
        draft.pages[page.id] = {
          id: page.id,
          name: String(page.name || '新页面').slice(0, 120),
          order: finite(page.order) ? page.order : nextOrder(Object.values(draft.pages))
        }
      }
      return { ok: true, doc: draft, prior: { kind: 'page', page: { ...draft.pages[page.id] } } }
    }
    case 'rename-page': {
      const page = draft.pages[op.pageId]
      if (!page) return refusal('页面不存在', 'no-such-page')
      const name = String(op.name == null ? '' : op.name).trim()
      if (!name) return refusal('页面名不能为空')
      const prior = { kind: 'page', page: { ...page } }
      draft.pages[op.pageId] = { ...page, name: name.slice(0, 120) }
      return { ok: true, doc: draft, prior }
    }
    case 'reorder-page': {
      const page = draft.pages[op.pageId]
      if (!page) return refusal('页面不存在', 'no-such-page')
      if (!finite(op.order)) return refusal('页面顺序无效')
      const prior = { kind: 'page', page: { ...page } }
      draft.pages[op.pageId] = { ...page, order: op.order }
      return { ok: true, doc: draft, prior }
    }
    case 'remove-page': {
      const page = draft.pages[op.pageId]
      if (!page) return refusal('页面不存在', 'no-such-page')
      const resting = pagesOf(draft).filter((item) => !isDividerPage(item))
      if (resting.length <= 1) return refusal('不能删除最后一页', 'last-page')
      if (nodesOf(draft, op.pageId).length > 0)
        return refusal('页面仍有内容，先移走或删除其中的节点', 'page-not-empty')
      delete draft.pages[op.pageId]
      return { ok: true, doc: draft, prior: { kind: 'page', page: { ...page } } }
    }
    case 'set-node-page': {
      const node = draft.nodes[op.id]
      if (!node) return refusal('节点不存在')
      if (!draft.pages[op.pageId]) return refusal('页面不存在', 'no-such-page')
      const prior = { kind: 'node', node: { ...node } }
      draft.nodes[op.id] = { ...node, pageId: op.pageId }
      return { ok: true, doc: draft, prior }
    }
    default:
      return refusal('未知操作类型')
  }
}

/** 撤销操作：把 prior 还原成一条正向 op。 */
function invertOp(prior, op) {
  switch (prior.kind) {
    case 'none':
      return { type: 'remove', id: op.node ? op.node.id : op.id }
    case 'node': {
      const node = prior.node
      switch (op.type) {
        case 'create':
        case 'duplicate':
          return { type: 'remove', id: node.id }
        case 'remove':
          return { type: 'create', node }
        case 'move':
          return { type: 'move', id: node.id, x: node.x, y: node.y }
        case 'resize':
          return {
            type: 'resize',
            id: node.id,
            x: node.x,
            y: node.y,
            width: node.width,
            height: node.height,
            wrapWidth:
              node.content && node.content.wrapWidth !== undefined ? node.content.wrapWidth : null
          }
        case 'rename':
          return { type: 'rename', id: node.id, name: node.name }
        case 'reorder':
          return { type: 'reorder', id: node.id, order: node.order }
        case 'set-home-url':
          return {
            type: 'set-home-url',
            id: node.id,
            homeUrl: node.content.homeUrl,
            pendingHomeUrl: null
          }
        case 'set-text':
          return {
            type: 'set-text',
            id: node.id,
            text: node.content.text,
            width: node.width,
            height: node.height
          }
        case 'set-text-size':
          return {
            type: 'set-text-size',
            id: node.id,
            size: node.content.size || 'medium',
            width: node.width,
            height: node.height
          }
        case 'set-image-alt':
          return { type: 'set-image-alt', id: node.id, alt: node.content.alt || '' }
        case 'set-node-page':
          return { type: 'set-node-page', id: node.id, pageId: node.pageId }
        default:
          return null
      }
    }
    case 'page': {
      switch (op.type) {
        case 'create-page':
          return { type: 'remove-page', pageId: prior.page.id }
        case 'remove-page':
          return { type: 'create-page', page: prior.page }
        case 'rename-page':
          return { type: 'rename-page', pageId: prior.page.id, name: prior.page.name }
        case 'reorder-page':
          return { type: 'reorder-page', pageId: prior.page.id, order: prior.page.order }
        default:
          return null
      }
    }
    default:
      return null
  }
}

/** 一批操作原子应用：任一失败则整批不生效。 */
function applyOps(doc, ops, context = {}) {
  if (!Array.isArray(ops) || ops.length === 0) return refusal('没有操作')
  if (ops.length > MAX_OPS_PER_REQUEST) return refusal(`一次最多 ${MAX_OPS_PER_REQUEST} 个操作`)
  let current = doc
  const entries = []
  for (const op of ops) {
    const result = applyOp(current, op)
    if (!result.ok) return result
    current = { ...result.doc, revision: current.revision + 1 }
    entries.push({
      revision: current.revision,
      op,
      prior: result.prior,
      at: context.at || new Date().toISOString()
    })
  }
  return { ok: true, doc: current, entries }
}

// ---------------- 持久化 ----------------

const DOC_COLUMNS = 'doc_id, project_id, revision, doc, created_at, updated_at'

function ensureTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_docs (
      doc_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      doc TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS canvas_ops (
      doc_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      author TEXT NOT NULL,
      at INTEGER NOT NULL,
      op TEXT NOT NULL,
      PRIMARY KEY (doc_id, revision)
    );
    CREATE TABLE IF NOT EXISTS canvas_registry (
      project_id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      view TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
  `)
}

function readDoc(db, docId) {
  const row = db.prepare(`SELECT ${DOC_COLUMNS} FROM canvas_docs WHERE doc_id = ?`).get(docId)
  if (!row) return null
  try {
    return JSON.parse(row.doc)
  } catch {
    return null
  }
}

function writeDoc(db, doc) {
  const stamp = now()
  db.prepare(
    `INSERT INTO canvas_docs(doc_id, project_id, revision, doc, created_at, updated_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(doc_id) DO UPDATE SET revision = excluded.revision, doc = excluded.doc, updated_at = excluded.updated_at`
  ).run(doc.docId, String(doc.projectId || ''), doc.revision, JSON.stringify(doc), stamp, stamp)
}

function docForProject(db, projectId) {
  const row = db.prepare('SELECT doc_id FROM canvas_registry WHERE project_id = ?').get(projectId)
  if (row) {
    const existing = readDoc(db, row.doc_id)
    if (existing) return existing
  }
  const docId = uid()
  const doc = { ...emptyDoc(docId), projectId }
  writeDoc(db, doc)
  db.prepare(
    `INSERT INTO canvas_registry(project_id, doc_id, view, created_at) VALUES(?,?,?,?)
     ON CONFLICT(project_id) DO UPDATE SET doc_id = excluded.doc_id`
  ).run(projectId, docId, '{}', now())
  return doc
}

function readView(db, projectId) {
  const row = db.prepare('SELECT view FROM canvas_registry WHERE project_id = ?').get(projectId)
  if (!row) return {}
  try {
    return JSON.parse(row.view) || {}
  } catch {
    return {}
  }
}

function writeView(db, projectId, view) {
  db.prepare('UPDATE canvas_registry SET view = ? WHERE project_id = ?').run(
    JSON.stringify(view),
    projectId
  )
}

// ---------------- 服务 ----------------

function createCanvasService({ db, broadcast }) {
  ensureTables(db)
  /** 撤销栈只驻内存：重启后画布内容仍在，撤销历史从头开始。 */
  const history = new Map() // docId -> { undo: [], redo: [] }

  const stackOf = (docId) => {
    let stack = history.get(docId)
    if (!stack) {
      stack = { undo: [], redo: [] }
      history.set(docId, stack)
    }
    return stack
  }

  function snapshot(projectId) {
    if (!projectId) throw new Error('缺少项目 id')
    const doc = docForProject(db, projectId)
    const stack = stackOf(doc.docId)
    return {
      doc,
      view: readView(db, projectId),
      canUndo: stack.undo.length > 0,
      canRedo: stack.redo.length > 0
    }
  }

  function commit(projectId, doc, entries) {
    writeDoc(db, doc)
    const insert = db.prepare(
      'INSERT OR REPLACE INTO canvas_ops(doc_id, revision, author, at, op) VALUES(?,?,?,?,?)'
    )
    for (const entry of entries) {
      insert.run(
        doc.docId,
        entry.revision,
        entry.author || 'user',
        Date.parse(entry.at) || now(),
        JSON.stringify(entry.op)
      )
    }
    // 同步 outbox：整份文档作为一个变更（按项目）。没有 sync_changes 表时静默跳过。
    try {
      db.prepare(
        `INSERT INTO sync_changes(change_id, device_id, entity, entity_id, op, payload, base_version, new_version, created_at)
         VALUES(lower(hex(randomblob(16))),
           COALESCE((SELECT json_extract(value,'$') FROM settings WHERE key='syncDeviceId'),'local'),
           'canvas_docs', ?, 'update', ?, ?, ?, unixepoch()*1000)`
      ).run(
        projectId,
        JSON.stringify({
          id: projectId,
          doc_id: doc.docId,
          project_id: projectId,
          revision: doc.revision,
          doc: JSON.stringify(doc),
          created_at: now(),
          updated_at: Date.now()
        }),
        null,
        doc.revision
      )
    } catch {
      // 未启用同步（例如 :memory: 或旧库）时不影响画布写入
    }
    if (broadcast)
      broadcast('canvas:updated', { projectId, docId: doc.docId, revision: doc.revision })
  }

  function apply(projectId, rawOps, author = 'user') {
    if (!projectId) return refusal('缺少项目 id')
    if (!AUTHORS.has(author)) return refusal('作者标记无效')
    const ops = Array.isArray(rawOps) ? rawOps : [rawOps]
    const doc = docForProject(db, projectId)
    const result = applyOps(doc, ops, {})
    if (!result.ok) return result
    const next = { ...result.doc, projectId }
    commit(
      projectId,
      next,
      result.entries.map((entry) => ({ ...entry, author }))
    )
    const stack = stackOf(next.docId)
    for (const entry of result.entries) stack.undo.push({ op: entry.op, prior: entry.prior })
    while (stack.undo.length > HISTORY_LIMIT) stack.undo.shift()
    stack.redo.length = 0
    return { ok: true, doc: next, canUndo: stack.undo.length > 0, canRedo: false }
  }

  function undo(projectId) {
    const doc = docForProject(db, projectId)
    const stack = stackOf(doc.docId)
    const entry = stack.undo.pop()
    if (!entry) return { ok: false, reason: '没有可撤销的操作', doc }
    const inverse = invertOp(entry.prior, entry.op)
    if (!inverse) return { ok: false, reason: '该操作不可撤销', doc }
    const result = applyOp(doc, inverse, {})
    if (!result.ok) return { ok: false, reason: result.reason, doc }
    const next = { ...result.doc, projectId }
    commit(projectId, next, [
      { revision: next.revision, op: inverse, at: new Date().toISOString(), author: 'user' }
    ])
    // 重做要重放「原始操作」；prior 取应用逆操作之前的状态，撤销时才能再次还原。
    stack.redo.push({ op: entry.op, prior: result.prior })
    return { ok: true, doc: next, canUndo: stack.undo.length > 0, canRedo: true }
  }

  function redo(projectId) {
    const doc = docForProject(db, projectId)
    const stack = stackOf(doc.docId)
    const entry = stack.redo.pop()
    if (!entry) return { ok: false, reason: '没有可重做的操作', doc }
    const result = applyOp(doc, entry.op, {})
    if (!result.ok) return { ok: false, reason: result.reason, doc }
    const next = { ...result.doc, projectId }
    commit(projectId, next, [
      { revision: next.revision, op: entry.op, at: new Date().toISOString(), author: 'user' }
    ])
    stack.undo.push({ op: entry.op, prior: result.prior })
    return { ok: true, doc: next, canUndo: true, canRedo: stack.redo.length > 0 }
  }

  function saveView(projectId, view) {
    if (!projectId) return { ok: false }
    // 先确保注册行存在：首次进入画布就调相机/切页时，UPDATE 会静默落空。
    docForProject(db, projectId)
    const merged = { ...readView(db, projectId), ...(view || {}) }
    writeView(db, projectId, merged)
    return { ok: true, view: merged }
  }

  return { snapshot, apply, undo, redo, saveView }
}

/** 新建帧的规格：默认 900×620，落在当前页内容右侧。 */
function createFrameNode(doc, { pageId, url, name, width, height, x, y } = {}) {
  const targetPage = pageId && doc.pages[pageId] ? pageId : firstRestingPageId(doc)
  const size = {
    width: Math.round(Math.min(2400, Math.max(240, Number(width) || 900))),
    height: Math.round(Math.min(2000, Math.max(160, Number(height) || 620)))
  }
  const position = finite(x) && finite(y) ? { x, y } : nextPosition(doc, targetPage, size)
  const homeUrl = String(url || 'about:blank')
  return {
    id: uid(),
    kind: 'browser',
    pageId: targetPage,
    name: String(name || homeUrl.replace(/^https?:\/\//, '')).slice(0, 120),
    x: position.x,
    y: position.y,
    width: size.width,
    height: size.height,
    order: nextOrder(nodesOf(doc, targetPage)),
    content: { homeUrl }
  }
}

function createTextNode(doc, { pageId, text, size = 'medium', x, y } = {}) {
  const targetPage = pageId && doc.pages[pageId] ? pageId : firstRestingPageId(doc)
  const widths = { small: 320, medium: 480, large: 640 }
  const widthsValue = widths[size] || widths.medium
  const position = finite(x) && finite(y) ? { x, y } : nextPosition(doc, targetPage)
  return {
    id: uid(),
    kind: 'text',
    pageId: targetPage,
    name: String(text || '文本').slice(0, 60),
    x: position.x,
    y: position.y,
    width: widthsValue,
    height: 72,
    order: nextOrder(nodesOf(doc, targetPage)),
    content: {
      text: String(text || ''),
      size: size in widths ? size : 'medium',
      wrapWidth: widthsValue
    }
  }
}

/**
 * 批量复制：副本偏移 (dx, dy)，层级接在当前最高之后，id 全部重新生成。
 * `targetPageId` 给了就挪到那一页（跨页粘贴）；分区跳过（它是容器，不复制）。
 */
function duplicateOps(doc, ids, { offsetX = 40, offsetY = 40, targetPageId } = {}) {
  const dx = Number.isFinite(Number(offsetX)) ? Number(offsetX) : 40
  const dy = Number.isFinite(Number(offsetY)) ? Number(offsetY) : 40
  if (targetPageId !== undefined && !doc.pages[targetPageId]) {
    return { ok: false, reason: '目标页面不存在' }
  }
  let order = Object.values(doc.nodes).reduce((max, node) => Math.max(max, node.order), -1)
  const ops = []
  const minted = []
  for (const id of Array.isArray(ids) ? ids : []) {
    const node = doc.nodes[String(id)]
    if (!node) return { ok: false, reason: `找不到对象 ${String(id)}` }
    if (node.kind === 'section') continue
    // 深拷贝：节点里可能带嵌套的 content，共用一个对象会让后续修改互相污染
    const copy = JSON.parse(JSON.stringify(node))
    copy.id = uid()
    copy.x = node.x + dx
    copy.y = node.y + dy
    copy.order = order += 1
    if (targetPageId !== undefined) copy.pageId = targetPageId
    ops.push({ type: 'duplicate', node: copy })
    minted.push(copy)
  }
  if (ops.length === 0) return { ok: false, reason: '没有可复制的对象' }
  return { ok: true, ops, minted }
}

/**
 * 端口跟随：预览换了端口时，把所有指向旧端口的帧改到新端口。
 * 只改 host 相同、端口精确匹配的 http 地址，不碰外链与已固定 pendingHomeUrl 的帧。
 */
function portFollowOps(doc, fromPort, toPort) {
  const from = Number(fromPort)
  const to = Number(toPort)
  if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return []
  const ops = []
  for (const node of Object.values(doc.nodes)) {
    if (node.kind !== 'browser') continue
    const home = String(node.content.homeUrl || '')
    let url
    try {
      url = new URL(home)
    } catch {
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
    // URL 会把默认端口归一成空串：80/443 要用显式比较，不能只看 url.port
    const actual = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    if (actual !== from) continue
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') continue
    url.port = String(to)
    ops.push({ type: 'set-home-url', id: node.id, homeUrl: url.toString() })
  }
  return ops
}

/**
 * 层级调整：返回若干条 reorder op。front/back 直接越顶/越底；
 * forward/backward 取相邻两个 order 的中点，避免整页重排。
 */
function stackOps(doc, id, position) {
  const node = doc.nodes[id]
  if (!node) return { ok: false, reason: '节点不存在' }
  if (node.kind === 'section') return { ok: false, reason: '分区始终在最底层' }
  if (!['front', 'back', 'forward', 'backward'].includes(position)) {
    return { ok: false, reason: '层级位置无效' }
  }
  const stack = nodesOf(doc, resolvePageId(doc, node)).filter((item) => item.kind !== 'section')
  const index = stack.findIndex((item) => item.id === id)
  if (index === -1) return { ok: false, reason: '节点不在当前页' }
  const up = position === 'front' || position === 'forward'
  if (up ? index === stack.length - 1 : index === 0) {
    return { ok: false, reason: up ? '已经在最上层' : '已经在最下层' }
  }
  const top = stack[stack.length - 1]
  const bottom = stack[0]
  const step = up ? 1 : -1
  const neighbour = stack[index + step]
  const beyond = stack[index + 2 * step]
  const order =
    position === 'front'
      ? top.order + 1
      : position === 'back'
        ? bottom.order - 1
        : beyond === undefined
          ? neighbour.order + step
          : (neighbour.order + beyond.order) / 2
  return { ok: true, ops: [{ type: 'reorder', id, order }] }
}

/** 图片节点：默认最宽 640，等比缩放；尺寸由调用方测量后传入。 */
function createImageNode(doc, { pageId, imageId, name, width, height, alt, x, y } = {}) {
  const targetPage = pageId && doc.pages[pageId] ? pageId : firstRestingPageId(doc)
  const maxSide = 640
  const rawWidth = Number(width) > 0 ? Number(width) : maxSide
  const rawHeight = Number(height) > 0 ? Number(height) : maxSide
  const scale = Math.min(1, maxSide / Math.max(rawWidth, rawHeight))
  const size = {
    width: Math.max(1, Math.round(rawWidth * scale)),
    height: Math.max(1, Math.round(rawHeight * scale))
  }
  const position = finite(x) && finite(y) ? { x, y } : nextPosition(doc, targetPage)
  return {
    id: uid(),
    kind: 'image',
    pageId: targetPage,
    name: String(name || '图片').slice(0, 120),
    x: position.x,
    y: position.y,
    width: size.width,
    height: size.height,
    order: nextOrder(nodesOf(doc, targetPage)),
    content: {
      imageId: String(imageId),
      name: String(name || '图片').slice(0, 120),
      originalWidth: Math.max(1, Math.round(rawWidth)),
      originalHeight: Math.max(1, Math.round(rawHeight)),
      ...(alt ? { alt: String(alt).slice(0, 200) } : {})
    }
  }
}

/** 草图节点：指向一份 artifact 的某一页；节点只存 id 与路径，不存字节。 */
function createArtifactNode(doc, { pageId, artifactId, pagePath, name, width, height, x, y } = {}) {
  const targetPage = pageId && doc.pages[pageId] ? pageId : firstRestingPageId(doc)
  const size = {
    width: Math.round(Math.min(2400, Math.max(240, Number(width) || 1280))),
    height: Math.round(Math.min(2000, Math.max(160, Number(height) || 900)))
  }
  const position = finite(x) && finite(y) ? { x, y } : nextPosition(doc, targetPage)
  return {
    id: uid(),
    kind: 'artifact',
    pageId: targetPage,
    name: String(name || '草图').slice(0, 120),
    x: position.x,
    y: position.y,
    width: size.width,
    height: size.height,
    order: nextOrder(nodesOf(doc, targetPage)),
    content: {
      artifactId: String(artifactId),
      pagePath: String(pagePath || 'pages/index.html')
    }
  }
}

function createPage(doc, name) {
  return {
    id: uid(),
    name: String(name || '新页面').slice(0, 120),
    order: nextOrder(Object.values(doc.pages))
  }
}

// ---------------- IPC ----------------

function registerCanvasIpc({ ipcMain, service }) {
  const handle = (channel, fn) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, payload) => fn(payload || {}))
  }
  handle('canvas:snapshot', ({ projectId }) => service.snapshot(projectId))
  handle('canvas:op', ({ projectId, op, ops }) => service.apply(projectId, ops || op, 'user'))
  handle('canvas:undo', ({ projectId }) => service.undo(projectId))
  handle('canvas:redo', ({ projectId }) => service.redo(projectId))
  handle('canvas:view', ({ projectId, view }) => service.saveView(projectId, view))
}

module.exports = {
  SCHEMA_VERSION,
  MAX_OPS_PER_REQUEST,
  HISTORY_LIMIT,
  emptyDoc,
  firstRestingPageId,
  pagesOf,
  nodesOf,
  resolvePageId,
  nextPosition,
  overlapsOf,
  applyOp,
  applyOps,
  invertOp,
  createCanvasService,
  registerCanvasIpc,
  createFrameNode,
  createTextNode,
  createImageNode,
  createArtifactNode,
  stackOps,
  portFollowOps,
  duplicateOps,
  createPage,
  uid
}
