const crypto = require('node:crypto')
const { REASONS, canAdoptRemote } = require('./conflict-reasons')
const { ROLES, remoteError, transaction } = require('../remote/protocol')

const ENTITY_COLUMNS = Object.freeze({
  projects: Object.freeze([
    'id',
    'name',
    'pinned',
    'sort',
    'created_at',
    'updated_at',
    'deleted_at'
  ]),
  conversations: Object.freeze([
    'id',
    'title',
    'pinned',
    'provider_id',
    'model',
    'system_prompt',
    'context_policy',
    'project_id',
    'permission',
    'origin',
    'parent_id',
    'created_by_run',
    'created_at',
    'updated_at',
    'deleted_at'
  ]),
  messages: Object.freeze([
    'id',
    'conversation_id',
    'role',
    'content',
    'tool_calls',
    'attachments',
    'meta',
    'status',
    'seq',
    'created_at',
    'updated_at',
    'deleted_at'
  ])
})

// 画布文档：整份 doc 作为一个同步单元（按项目），避免逐节点合并产生的结构冲突。
const CANVAS_ENTITY = 'canvas_docs'
const CANVAS_COLUMNS = Object.freeze([
  'id',
  'doc_id',
  'project_id',
  'revision',
  'doc',
  'created_at',
  'updated_at'
])

const REQUIRED_COLUMNS = Object.freeze({
  projects: Object.freeze(['name', 'path', 'created_at', 'updated_at']),
  canvas_docs: Object.freeze(['doc', 'project_id', 'created_at', 'updated_at']),
  conversations: Object.freeze(['title', 'created_at', 'updated_at']),
  messages: Object.freeze(['conversation_id', 'role', 'seq', 'created_at', 'updated_at'])
})

const DEFAULT_LEASE_MS = 30000
const MAX_LEASE_MS = 86400000
const MAX_PULL_LIMIT = 1000
const MAX_PUSH_BATCH = 1000

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function parsePayload(value) {
  if (value === null || value === undefined) return null
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function readSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key)
  return row ? parsePayload(row.value) : undefined
}

function localDeviceId(db) {
  const value = readSetting(db, 'syncDeviceId')
  return typeof value === 'string' && value ? value : 'local'
}

function requireAuth(auth) {
  if (
    !auth ||
    typeof auth.deviceId !== 'string' ||
    !auth.deviceId.trim() ||
    !Array.isArray(ROLES[auth.role])
  ) {
    throw remoteError('UNAUTHENTICATED', '同步请求未认证', 401)
  }
}

function requireEnabled(db) {
  if (readSetting(db, 'syncEnabled') !== true) {
    throw remoteError('SYNC_DISABLED', '设备数据同步已停用', 403)
  }
}

function requireOperate(auth) {
  requireAuth(auth)
  if (!ROLES[auth.role].includes('operate')) {
    throw remoteError('FORBIDDEN', '当前设备没有同步操作权限', 403)
  }
}

function requireText(value, label, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw remoteError('INVALID_SYNC_CHANGE', `${label}无效`)
  }
  return value
}

function nullableVersion(value) {
  return value === null || value === undefined ? null : value
}

function requireVersion(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw remoteError('INVALID_SYNC_CHANGE', `${label}无效`)
  }
  return value
}

function validatePayload(entity, entityId, payload) {
  if (!isPlainObject(payload)) {
    throw remoteError('INVALID_SYNC_CHANGE', 'payload 必须是对象')
  }
  const allowed = entity === CANVAS_ENTITY ? CANVAS_COLUMNS : ENTITY_COLUMNS[entity]
  if (!allowed) throw remoteError('INVALID_SYNC_CHANGE', `未知实体 ${entity}`)
  for (const column of Object.keys(payload)) {
    if (!allowed.includes(column)) {
      throw remoteError('INVALID_SYNC_CHANGE', `payload 列 ${column} 不在白名单内`)
    }
    const value = payload[column]
    if (value === null) continue
    if (
      !['string', 'number'].includes(typeof value) ||
      (typeof value === 'number' && !Number.isFinite(value))
    ) {
      throw remoteError('INVALID_SYNC_CHANGE', `payload 列 ${column} 类型无效`)
    }
  }
  // 画布没有 id 列：它的"实体 id"就是项目 id，用 project_id 对齐
  if (entity === CANVAS_ENTITY) {
    if (payload.project_id !== entityId) {
      throw remoteError('INVALID_SYNC_CHANGE', 'payload.project_id 与 entityId 不一致')
    }
  } else if (payload.id !== entityId) {
    throw remoteError('INVALID_SYNC_CHANGE', 'payload.id 与 entityId 不一致')
  }
  for (const column of ['created_at', 'updated_at', 'deleted_at']) {
    if (payload[column] !== undefined && payload[column] !== null) {
      requireVersion(payload[column], `payload.${column}`)
    }
  }
  return payload
}

function validateRequiredRow(entity, row) {
  for (const column of REQUIRED_COLUMNS[entity]) {
    if (row[column] === undefined || row[column] === null) {
      throw remoteError('INVALID_SYNC_CHANGE', `payload 缺少必填列 ${column}`)
    }
  }
}

function normalizeChange(raw) {
  if (!isPlainObject(raw)) {
    throw remoteError('INVALID_SYNC_CHANGE', '同步变更必须是对象')
  }
  const changeId = requireText(raw.changeId, 'changeId')
  const deviceId = requireText(raw.deviceId, 'deviceId')
  const entity = requireText(raw.entity, 'entity', 32)
  // 画布是独立实体（主键是 doc_id，按 project_id 唯一），不在通用 ENTITY_COLUMNS 里
  if (entity !== CANVAS_ENTITY && !Object.hasOwn(ENTITY_COLUMNS, entity)) {
    throw remoteError('INVALID_SYNC_CHANGE', 'entity 不在白名单内')
  }
  const entityId = requireText(raw.entityId, 'entityId')
  if (raw.id !== undefined && raw.id !== entityId) {
    throw remoteError('INVALID_SYNC_CHANGE', 'id 与 entityId 不一致')
  }
  if (!['insert', 'update', 'delete'].includes(raw.op)) {
    throw remoteError('INVALID_SYNC_CHANGE', 'op 无效')
  }
  const payload = validatePayload(entity, entityId, raw.payload)
  const baseVersion = nullableVersion(raw.baseVersion)
  const newVersion = nullableVersion(raw.newVersion)

  if (raw.op === 'insert') {
    if (baseVersion !== null)
      throw remoteError('INVALID_SYNC_CHANGE', 'insert 的 baseVersion 必须为空')
    requireVersion(newVersion, 'newVersion')
    validateRequiredRow(entity, payload)
  } else if (raw.op === 'update') {
    requireVersion(baseVersion, 'baseVersion')
    requireVersion(newVersion, 'newVersion')
    if (newVersion < baseVersion) {
      throw remoteError('INVALID_SYNC_CHANGE', 'newVersion 不能小于 baseVersion')
    }
  } else {
    requireVersion(baseVersion, 'baseVersion')
    if (newVersion !== null) {
      throw remoteError('INVALID_SYNC_CHANGE', 'delete 的 newVersion 必须为空')
    }
  }

  if (
    newVersion !== null &&
    payload.updated_at !== undefined &&
    payload.updated_at !== newVersion
  ) {
    throw remoteError('INVALID_SYNC_CHANGE', 'payload.updated_at 与 newVersion 不一致')
  }
  if (
    raw.op === 'delete' &&
    payload.updated_at !== undefined &&
    payload.updated_at !== baseVersion
  ) {
    throw remoteError('INVALID_SYNC_CHANGE', 'payload.updated_at 与 baseVersion 不一致')
  }

  const leaseEpoch =
    raw.leaseEpoch === undefined || raw.leaseEpoch === null
      ? null
      : requireVersion(raw.leaseEpoch, 'leaseEpoch')
  return {
    changeId,
    deviceId,
    entity,
    entityId,
    op: raw.op,
    payload,
    baseVersion,
    newVersion,
    leaseEpoch
  }
}

function sanitizePayload(entity, payload) {
  if (!isPlainObject(payload)) return payload
  // 画布走自己的列白名单；早先只查 ENTITY_COLUMNS，读画布冲突会直接抛 TypeError
  const allowed = entity === CANVAS_ENTITY ? CANVAS_COLUMNS : ENTITY_COLUMNS[entity]
  if (!allowed) return payload
  return Object.fromEntries(
    allowed
      .filter((column) => Object.hasOwn(payload, column))
      .map((column) => [column, payload[column]])
  )
}

function mapChange(row) {
  return {
    seq: row.seq,
    changeId: row.change_id,
    deviceId: row.device_id,
    entity: row.entity,
    entityId: row.entity_id,
    op: row.op,
    payload: sanitizePayload(row.entity, parsePayload(row.payload)),
    baseVersion: row.base_version,
    newVersion: row.new_version,
    createdAt: row.created_at
  }
}

function mapConflict(row) {
  return {
    id: row.id,
    changeId: row.change_id,
    sourceDeviceId: row.source_device_id,
    entity: row.entity,
    entityId: row.entity_id,
    localPayload: sanitizePayload(row.entity, parsePayload(row.local_payload)),
    remotePayload: sanitizePayload(row.entity, parsePayload(row.remote_payload)),
    op: row.op,
    baseVersion: row.base_version,
    newVersion: row.new_version,
    leaseEpoch: row.lease_epoch,
    status: row.status,
    reason: row.reason || null,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  }
}

function withSyncApplying(db, changeId, write) {
  const previous = db.prepare("SELECT value FROM settings WHERE key='syncApplying'").get()
  db.prepare(
    "INSERT INTO settings(key,value) VALUES('syncApplying',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).run(JSON.stringify(`sync:${changeId}`))
  try {
    return write()
  } finally {
    if (previous) {
      db.prepare("UPDATE settings SET value=? WHERE key='syncApplying'").run(previous.value)
    } else {
      db.prepare("DELETE FROM settings WHERE key='syncApplying'").run()
    }
  }
}

function recordApplied(db, change, at) {
  db.prepare(
    `INSERT INTO sync_applied(change_id,source_device_id,applied_at) VALUES(?,?,?)
     ON CONFLICT(change_id) DO NOTHING`
  ).run(change.changeId, change.deviceId, at)
}

/** 提示型冲突：只记"发生了一次被拒的写入"，供界面告知用户，不提供覆盖选项。 */
function recordStaleRevision(db, change, localDoc, at) {
  return saveConflict(db, change, localDoc, 'stale_revision', at)
}

function saveConflict(db, change, local, reason, at) {
  const existing = db
    .prepare("SELECT * FROM sync_conflicts WHERE change_id=? AND status='open' LIMIT 1")
    .get(change.changeId)
  if (existing) return { ...mapConflict(existing), reason }
  const id = crypto.randomUUID()
  db.prepare(
    `INSERT INTO sync_conflicts(id,change_id,source_device_id,entity,entity_id,local_payload,
     remote_payload,op,base_version,new_version,lease_epoch,status,reason,created_at,resolved_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,'open',?,?,NULL)`
  ).run(
    id,
    change.changeId,
    change.deviceId,
    change.entity,
    change.entityId,
    local ? JSON.stringify(local) : null,
    JSON.stringify(change.payload),
    change.op,
    change.baseVersion,
    change.newVersion,
    change.leaseEpoch ?? null,
    reason,
    at
  )
  return {
    ...mapConflict(db.prepare('SELECT * FROM sync_conflicts WHERE id=?').get(id)),
    reason
  }
}

function createSyncService({ db, authService, now = Date.now, notify } = {}) {
  if (!db || !authService || typeof authService.requireGrant !== 'function') {
    throw new TypeError('createSyncService requires db and authService')
  }

  function requireLease(conversationId, auth, at = now(), epoch = null) {
    const lease = db
      .prepare('SELECT * FROM sync_leases WHERE conversation_id=?')
      .get(conversationId)
    if (
      !lease ||
      lease.owner_device_id !== auth.deviceId ||
      lease.expires_at <= at ||
      (epoch !== null && lease.epoch !== epoch)
    ) {
      throw remoteError('SYNC_LEASE_REQUIRED', '会话写租约无效或已过期', 409)
    }
    return lease
  }

  function messageConversation(change) {
    const payloadId = change.payload.conversation_id
    if (payloadId !== undefined && payloadId !== null) {
      requireText(payloadId, 'payload.conversation_id')
    }
    let currentId = null
    if (change.op !== 'insert') {
      const current = db
        .prepare('SELECT conversation_id FROM messages WHERE id=?')
        .get(change.entityId)
      currentId = current ? current.conversation_id : null
    }
    return {
      currentId,
      targetId: change.op === 'delete' && currentId ? currentId : (payloadId ?? currentId)
    }
  }

  function authorizeConversationWrite(auth, conversationId, at = now(), epoch = null) {
    authService.requireGrant(auth, conversationId, 'operate')
    if (epoch === null) throw remoteError('SYNC_LEASE_REQUIRED', '会话写租约 epoch 缺失', 409)
    requireLease(conversationId, auth, at, epoch)
  }

  function authorizeChange(auth, change) {
    if (change.deviceId !== auth.deviceId) {
      throw remoteError('FORBIDDEN', '不能以其他设备身份推送同步变更', 403)
    }
    if (change.entity === 'projects') {
      requireOperate(auth)
      if (change.op !== 'update') {
        throw remoteError(
          'INVALID_SYNC_CHANGE',
          '远端只能同步项目元数据，不能创建或删除本地项目',
          400
        )
      }
      return
    }
    const at = now()
    if (change.entity === 'conversations') {
      if (change.op === 'insert') {
        requireOperate(auth)
      } else {
        authorizeConversationWrite(auth, change.entityId, at, change.leaseEpoch)
      }
      return
    }
    // 画布是项目级资源：与项目元数据同一权限口径（operate），不走会话租约
    if (change.entity === CANVAS_ENTITY) {
      requireOperate(auth)
      return
    }
    const conversation = messageConversation(change)
    if (!conversation.targetId) {
      throw remoteError('INVALID_SYNC_CHANGE', '消息变更缺少 conversation_id')
    }
    authorizeConversationWrite(auth, conversation.targetId, at, change.leaseEpoch)
    if (
      change.op === 'update' &&
      conversation.currentId &&
      conversation.currentId !== conversation.targetId
    ) {
      authorizeConversationWrite(auth, conversation.currentId, at, change.leaseEpoch)
    }
  }

  /**
   * 画布文档的接收端：整份 doc 作为同步单元，按 `project_id` 定位。
   *
   * 与其它实体的差别：
   * - 主键是 `doc_id`，但"一个项目一份文档"，所以按 `project_id` 唯一；
   * - 冲突以 `revision` 为准，落后就 409，不做逐字段合并（合并会把结构冲突变成静默丢数据）。
   */
  function applyCanvasChange(db, change, at, hooks) {
    const incoming = change.payload
    let incomingDoc
    try {
      incomingDoc = JSON.parse(incoming.doc)
    } catch {
      throw remoteError('INVALID_SYNC_CHANGE', '画布 doc 不是合法 JSON')
    }
    if (!incomingDoc || typeof incomingDoc.docId !== 'string') {
      throw remoteError('INVALID_SYNC_CHANGE', '画布 doc 缺少 docId')
    }
    const existing = db
      .prepare('SELECT doc, updated_at FROM canvas_docs WHERE project_id=?')
      .get(incoming.project_id)
    if (existing) {
      let localDoc = null
      try {
        localDoc = JSON.parse(existing.doc)
      } catch {
        localDoc = null
      }
      // revision 只增不减：落后的整份覆盖会丢掉本地更新，按冲突处理。
      // 同时落一条"提示型"冲突记录：否则用户只会觉得"我这边画布没同步过去"，
      // 而界面上什么都不显示。这类记录只允许"保留本地"——"采用远端"等于
      // 用旧版本覆盖新版本，是数据损坏，不该提供。
      if (localDoc && Number(localDoc.revision) > Number(incomingDoc.revision)) {
        // 这里只抛错。提示记录必须由调用方在事务外补写——在事务里写会被回滚。
        throw remoteError('CONFLICT', '本地画布版本更新', 409)
      }
    }
    hooks.withApplying(db, change.changeId, () => {
      if (existing) {
        db.prepare(
          'UPDATE canvas_docs SET doc_id=?, revision=?, doc=?, updated_at=? WHERE project_id=?'
        ).run(
          incoming.doc_id,
          incomingDoc.revision,
          incoming.doc,
          incoming.updated_at,
          incoming.project_id
        )
      } else {
        db.prepare(
          `INSERT INTO canvas_docs(doc_id, project_id, revision, doc, created_at, updated_at)
         VALUES(?,?,?,?,?,?)`
        ).run(
          incoming.doc_id,
          incoming.project_id,
          incomingDoc.revision,
          incoming.doc,
          incoming.created_at,
          incoming.updated_at
        )
      }
      hooks.recordApplied(db, change, at)
    })
    // 画布被远端改写后必须广播：界面靠 `canvas:updated` 触发重载，
    // 不广播的话"这边显示的还是旧版面"，而用户不知道要手动刷新。
    if (typeof hooks.notify === 'function') {
      hooks.notify('canvas:updated', {
        projectId: incoming.project_id,
        revision: incomingDoc.revision,
        source: 'sync'
      })
    }
    return {
      applied: {
        changeId: change.changeId,
        entity: change.entity,
        entityId: change.entityId,
        idempotent: false
      }
    }
  }

  function applyChange(change) {
    return transaction(db, () => {
      const applied = db
        .prepare('SELECT * FROM sync_applied WHERE change_id=?')
        .get(change.changeId)
      if (applied) {
        if (applied.source_device_id !== change.deviceId) {
          throw remoteError('IDEMPOTENCY_CONFLICT', 'change_id 已属于其他设备', 409)
        }
        return { applied: { changeId: change.changeId, idempotent: true } }
      }

      const at = now()
      // canvas_docs 没有 id 列，主键是 doc_id、按 project_id 唯一；通用查询在这里会直接抛 SQL 错误
      if (change.entity === CANVAS_ENTITY) {
        return applyCanvasChange(db, change, at, {
          withApplying: withSyncApplying,
          recordApplied,
          notify
        })
      }
      const local = db.prepare(`SELECT * FROM ${change.entity} WHERE id=?`).get(change.entityId)
      let reason = null
      if (change.op === 'insert' && local) reason = 'row_exists'
      if (
        change.entity === 'messages' &&
        change.op === 'insert' &&
        change.payload.deleted_at == null &&
        db
          .prepare(
            'SELECT 1 FROM messages WHERE conversation_id=? AND seq=? AND deleted_at IS NULL'
          )
          .get(change.payload.conversation_id, change.payload.seq)
      ) {
        reason = 'sequence_exists'
      }
      if (change.op !== 'insert' && !local) reason = 'row_missing'
      if (change.op !== 'insert' && local && local.updated_at !== change.baseVersion) {
        reason = 'version_mismatch'
      }
      if (reason) return { conflict: saveConflict(db, change, local, reason, at) }

      if (change.op === 'update') {
        validateRequiredRow(change.entity, {
          ...local,
          ...change.payload,
          updated_at: change.newVersion
        })
      }

      withSyncApplying(db, change.changeId, () => {
        if (change.op === 'insert') {
          const columns = Object.keys(change.payload)
          const placeholders = columns.map(() => '?').join(',')
          db.prepare(
            `INSERT INTO ${change.entity} (${columns.join(',')}) VALUES (${placeholders})`
          ).run(...columns.map((column) => change.payload[column]))
        } else if (change.op === 'update') {
          const values = { ...change.payload, updated_at: change.newVersion }
          const columns = Object.keys(values).filter((column) => column !== 'id')
          db.prepare(
            `UPDATE ${change.entity} SET ${columns.map((column) => `${column}=?`).join(',')} WHERE id=?`
          ).run(...columns.map((column) => values[column]), change.entityId)
        } else {
          db.prepare(`DELETE FROM ${change.entity} WHERE id=?`).run(change.entityId)
        }
        recordApplied(db, change, at)
      })

      return {
        applied: {
          changeId: change.changeId,
          entity: change.entity,
          entityId: change.entityId,
          idempotent: false
        }
      }
    })
  }

  function status(auth) {
    requireAuth(auth)
    const deviceId = localDeviceId(db)
    const pending = db
      .prepare('SELECT COUNT(*) AS count FROM sync_changes WHERE device_id=?')
      .get(deviceId).count
    const conflicts = db
      .prepare("SELECT COUNT(*) AS count FROM sync_conflicts WHERE status='open'")
      .get().count
    const lastSeq = db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM sync_changes').get().seq
    return {
      enabled: readSetting(db, 'syncEnabled') === true,
      deviceId,
      pending,
      conflicts,
      lastSeq
    }
  }

  function pull(auth, { after = 0, limit = 100 } = {}) {
    requireAuth(auth)
    requireEnabled(db)
    if (!Number.isSafeInteger(after) || after < 0) {
      throw remoteError('INVALID_SYNC_REQUEST', 'after 无效')
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PULL_LIMIT) {
      throw remoteError('INVALID_SYNC_REQUEST', 'limit 无效')
    }
    return transaction(db, () => {
      const rows = db
        .prepare('SELECT * FROM sync_changes WHERE seq>? ORDER BY seq LIMIT ?')
        .all(after, limit + 1)
      const hasMs = rows.length > limit
      const page = hasMs ? rows.slice(0, limit) : rows
      const nextCursor = page.length ? page[page.length - 1].seq : after
      db.prepare(
        `INSERT INTO sync_cursors(device_id,peer_device_id,cursor,updated_at) VALUES(?,?,?,?)
         ON CONFLICT(device_id,peer_device_id) DO UPDATE SET
         cursor=MAX(sync_cursors.cursor,excluded.cursor),updated_at=excluded.updated_at`
      ).run(localDeviceId(db), auth.deviceId, nextCursor, now())
      return { changes: page.map(mapChange), nextCursor, hasMs }
    })
  }

  function acquireLease(auth, { conversationId, ttlMs = DEFAULT_LEASE_MS } = {}) {
    requireAuth(auth)
    requireEnabled(db)
    requireText(conversationId, 'conversationId')
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_LEASE_MS) {
      throw remoteError('INVALID_SYNC_REQUEST', 'ttlMs 无效')
    }
    return transaction(db, () => {
      authService.requireGrant(auth, conversationId, 'operate')
      const at = now()
      const current = db
        .prepare('SELECT * FROM sync_leases WHERE conversation_id=?')
        .get(conversationId)
      if (current && current.expires_at > at) {
        if (current.owner_device_id !== auth.deviceId) {
          throw Object.assign(remoteError('SYNC_LEASE_HELD', '会话写租约被其他设备持有', 409), {
            ownerDeviceId: current.owner_device_id,
            epoch: current.epoch,
            expiresAt: current.expires_at
          })
        }
        const expiresAt = Math.max(current.expires_at, at + ttlMs)
        db.prepare('UPDATE sync_leases SET expires_at=? WHERE conversation_id=?').run(
          expiresAt,
          conversationId
        )
        return {
          ownerDeviceId: current.owner_device_id,
          epoch: current.epoch,
          expiresAt
        }
      }
      const epoch = current ? current.epoch + 1 : 1
      const expiresAt = at + ttlMs
      db.prepare(
        `INSERT INTO sync_leases(conversation_id,owner_device_id,epoch,expires_at) VALUES(?,?,?,?)
         ON CONFLICT(conversation_id) DO UPDATE SET owner_device_id=excluded.owner_device_id,
         epoch=excluded.epoch,expires_at=excluded.expires_at`
      ).run(conversationId, auth.deviceId, epoch, expiresAt)
      return { ownerDeviceId: auth.deviceId, epoch, expiresAt }
    })
  }

  function push(auth, { changes } = {}) {
    requireAuth(auth)
    requireEnabled(db)
    if (!Array.isArray(changes) || changes.length > MAX_PUSH_BATCH) {
      throw remoteError('INVALID_SYNC_REQUEST', 'changes 必须是同步变更数组')
    }
    const result = { applied: [], conflicts: [], rejected: [] }
    for (const raw of changes) {
      try {
        const change = normalizeChange(raw)
        const previous = db
          .prepare('SELECT source_device_id FROM sync_applied WHERE change_id=?')
          .get(change.changeId)
        if (previous) {
          if (previous.source_device_id !== change.deviceId) {
            throw remoteError('IDEMPOTENCY_CONFLICT', 'change_id 已属于其他设备', 409)
          }
          result.applied.push({ changeId: change.changeId, idempotent: true })
          continue
        }
        authorizeChange(auth, change)
        const outcome = applyChange(change)
        if (outcome.conflict) result.conflicts.push(outcome.conflict)
        else result.applied.push(outcome.applied)
      } catch (error) {
        const changeId =
          isPlainObject(raw) && typeof raw.changeId === 'string' ? raw.changeId : null
        // 画布落后版本：事务已回滚，提示记录必须在这里补写才留得住。
        // 其它错误不记录——它们要么是输入非法（用户改一下就行），要么已有自己的上报路径。
        if (
          error.code === 'CONFLICT' &&
          isPlainObject(raw) &&
          raw.entity === CANVAS_ENTITY &&
          typeof raw.entityId === 'string'
        ) {
          try {
            recordStaleRevision(
              db,
              {
                changeId,
                deviceId: raw.deviceId,
                entity: raw.entity,
                entityId: raw.entityId,
                payload: raw.payload,
                op: raw.op,
                baseVersion: raw.baseVersion,
                newVersion: raw.newVersion,
                leaseEpoch: raw.leaseEpoch
              },
              null,
              now()
            )
          } catch {
            // 记录失败不该影响"这次推送被拒"这个主结论
          }
        }
        result.rejected.push({
          changeId,
          code: error.code || 'SYNC_APPLY_FAILED',
          error: error.message || '同步变更应用失败'
        })
      }
    }
    return result
  }

  function listConflicts(auth) {
    requireAuth(auth)
    requireEnabled(db)
    return db
      .prepare("SELECT * FROM sync_conflicts WHERE status='open' ORDER BY created_at DESC,id DESC")
      .all()
      .map(mapConflict)
  }

  function resolveConflict(auth, { id, resolution } = {}) {
    requireAuth(auth)
    requireEnabled(db)
    requireText(id, 'id', 200)
    if (!['local', 'remote'].includes(resolution)) {
      throw remoteError('INVALID_SYNC_REQUEST', 'resolution 必须是 local 或 remote')
    }
    const initial = db.prepare('SELECT * FROM sync_conflicts WHERE id=?').get(id)
    if (!initial) throw remoteError('NOT_FOUND', '同步冲突不存在', 404)

    let remotePayload = null
    if (resolution === 'remote') {
      if (initial.entity !== CANVAS_ENTITY && !Object.hasOwn(ENTITY_COLUMNS, initial.entity)) {
        throw remoteError('INVALID_SYNC_CHANGE', '冲突 entity 不在白名单内')
      }
      remotePayload = validatePayload(
        initial.entity,
        initial.entity_id,
        sanitizePayload(initial.entity, parsePayload(initial.remote_payload))
      )
    }
    const localPayload = sanitizePayload(initial.entity, parsePayload(initial.local_payload))
    const selectedPayload = resolution === 'remote' ? remotePayload : localPayload
    function authorizeResolution() {
      // 画布与项目元数据同一口径：项目级 operate，不走会话租约
      if (initial.entity === 'projects' || initial.entity === CANVAS_ENTITY) {
        requireOperate(auth)
        return
      }
      let conversationId = initial.entity_id
      if (initial.entity === 'messages') {
        conversationId =
          selectedPayload?.conversation_id ??
          localPayload?.conversation_id ??
          parsePayload(initial.remote_payload)?.conversation_id
      }
      if (!conversationId) {
        throw remoteError('INVALID_SYNC_CHANGE', '冲突消息缺少 conversation_id')
      }
      authService.requireGrant(auth, conversationId, 'operate')
      if (resolution === 'remote') {
        if (initial.lease_epoch === null) {
          throw remoteError('SYNC_LEASE_REQUIRED', '冲突缺少写租约 epoch', 409)
        }
        requireLease(conversationId, auth, now(), initial.lease_epoch)
      }
    }
    authorizeResolution()

    return transaction(db, () => {
      const conflict = db.prepare('SELECT * FROM sync_conflicts WHERE id=?').get(id)
      if (!conflict) throw remoteError('NOT_FOUND', '同步冲突不存在', 404)
      if (conflict.status !== 'open') {
        if (conflict.status === `resolved_${resolution}`) {
          return { ...mapConflict(conflict), resolution, idempotent: true }
        }
        throw remoteError('STATE_CONFLICT', '同步冲突已按其他方式解决', 409)
      }

      authorizeResolution()
      const at = now()
      const change = {
        changeId: conflict.change_id,
        deviceId: conflict.source_device_id,
        entity: conflict.entity,
        entityId: conflict.entity_id,
        op: conflict.op,
        leaseEpoch: conflict.lease_epoch,
        payload: selectedPayload
      }
      if (resolution === 'local') {
        recordApplied(db, change, at)
      } else if (conflict.entity === CANVAS_ENTITY) {
        // 画布没有 id 列，且"采用远端"就是整份覆盖：直接走接收端的同一条路径
        applyCanvasChange(
          db,
          {
            ...change,
            payload: remotePayload,
            // applyCanvasChange 不看版本号字段，给出合法值即可
            baseVersion: null,
            newVersion: null
          },
          at,
          {
            withApplying: withSyncApplying,
            recordApplied,
            notify,
            recordNotice: recordStaleRevision
          }
        )
      } else {
        const current = db
          .prepare(`SELECT * FROM ${conflict.entity} WHERE id=?`)
          .get(conflict.entity_id)
        if (conflict.op !== 'delete') {
          validateRequiredRow(conflict.entity, { ...current, ...remotePayload })
        }
        withSyncApplying(db, conflict.change_id, () => {
          if (conflict.op === 'delete') {
            db.prepare(`DELETE FROM ${conflict.entity} WHERE id=?`).run(conflict.entity_id)
          } else {
            const columns = Object.keys(remotePayload)
            const values = { ...remotePayload, updated_at: conflict.new_version }
            const versionedUpdates = Object.keys(values).filter((column) => column !== 'id')
            if (current && versionedUpdates.length) {
              db.prepare(
                `UPDATE ${conflict.entity} SET ${versionedUpdates.map((column) => `${column}=?`).join(',')} WHERE id=?`
              ).run(...versionedUpdates.map((column) => values[column]), conflict.entity_id)
            } else if (!current) {
              const placeholders = columns.map(() => '?').join(',')
              db.prepare(
                `INSERT INTO ${conflict.entity} (${columns.join(',')}) VALUES (${placeholders})`
              ).run(...columns.map((column) => remotePayload[column]))
            }
          }
          recordApplied(db, change, at)
        })
      }
      db.prepare('UPDATE sync_conflicts SET status=?,resolved_at=? WHERE id=?').run(
        `resolved_${resolution}`,
        at,
        id
      )
      return {
        ...mapConflict(db.prepare('SELECT * FROM sync_conflicts WHERE id=?').get(id)),
        resolution,
        idempotent: false
      }
    })
  }

  /**
   * 桌面端的冲突入口：不走远程认证（本机用户就是设备主人），其它口径与远程一致。
   *
   * 为什么单开一个：远程那套要求 `auth.deviceId` 与角色，桌面没有"远程设备"这层身份；
   * 直接复用 `resolveConflict` 又会因为 `requireEnabled` 在"同步已停用"时拒绝——
   * 停用同步后残留的冲突仍然需要能清理。
   */
  function localConflicts() {
    return db
      .prepare("SELECT * FROM sync_conflicts WHERE status='open' ORDER BY created_at DESC,id DESC")
      .all()
      .map(mapConflict)
  }

  function localResolve({ id, resolution } = {}) {
    requireText(id, 'id', 200)
    if (!['local', 'remote'].includes(resolution)) {
      throw remoteError('INVALID_SYNC_REQUEST', 'resolution 必须是 local 或 remote')
    }
    const initial = db.prepare('SELECT * FROM sync_conflicts WHERE id=?').get(id)
    if (!initial) throw remoteError('NOT_FOUND', '同步冲突不存在', 404)
    // stale_revision：远端版本落后于本地，只能"保留本地"。
    // 提供"采用远端"等于用旧数据覆盖新数据，是数据损坏，不该给这个选项。
    if (resolution === 'remote' && !canAdoptRemote(initial.reason)) {
      throw remoteError(
        'INVALID_SYNC_REQUEST',
        `${REASONS[initial.reason]?.hint || '这类冲突不能采用远端内容'}`,
        409
      )
    }
    if (initial.status !== 'open') {
      if (initial.status === `resolved_${resolution}`) {
        return { ...mapConflict(initial), resolution, idempotent: true }
      }
      throw remoteError('STATE_CONFLICT', '同步冲突已按其他方式解决', 409)
    }
    const at = now()
    const change = {
      changeId: initial.change_id,
      deviceId: initial.source_device_id,
      entity: initial.entity,
      entityId: initial.entity_id,
      op: initial.op,
      leaseEpoch: initial.lease_epoch,
      payload:
        resolution === 'remote'
          ? sanitizePayload(initial.entity, parsePayload(initial.remote_payload))
          : sanitizePayload(initial.entity, parsePayload(initial.local_payload))
    }
    return transaction(db, () => {
      if (resolution === 'local') {
        recordApplied(db, change, at)
      } else if (initial.entity === CANVAS_ENTITY) {
        applyCanvasChange(
          db,
          { ...change, payload: change.payload, baseVersion: null, newVersion: null },
          at,
          {
            withApplying: withSyncApplying,
            recordApplied,
            notify,
            recordNotice: recordStaleRevision
          }
        )
      } else {
        const remotePayload = validatePayload(initial.entity, initial.entity_id, change.payload)
        const current = db
          .prepare(`SELECT * FROM ${initial.entity} WHERE id=?`)
          .get(initial.entity_id)
        if (initial.op !== 'delete') {
          validateRequiredRow(initial.entity, { ...current, ...remotePayload })
        }
        withSyncApplying(db, initial.change_id, () => {
          if (initial.op === 'delete') {
            db.prepare(`DELETE FROM ${initial.entity} WHERE id=?`).run(initial.entity_id)
          } else {
            const columns = Object.keys(remotePayload)
            const values = { ...remotePayload, updated_at: initial.new_version }
            const versionedUpdates = Object.keys(values).filter((column) => column !== 'id')
            if (current && versionedUpdates.length) {
              db.prepare(
                `UPDATE ${initial.entity} SET ${versionedUpdates.map((column) => `${column}=?`).join(',')} WHERE id=?`
              ).run(...versionedUpdates.map((column) => values[column]), initial.entity_id)
            } else if (!current) {
              const placeholders = columns.map(() => '?').join(',')
              db.prepare(
                `INSERT INTO ${initial.entity} (${columns.join(',')}) VALUES (${placeholders})`
              ).run(...columns.map((column) => remotePayload[column]))
            }
          }
          recordApplied(db, change, at)
        })
      }
      db.prepare('UPDATE sync_conflicts SET status=?,resolved_at=? WHERE id=?').run(
        `resolved_${resolution}`,
        at,
        id
      )
      return {
        ...mapConflict(db.prepare('SELECT * FROM sync_conflicts WHERE id=?').get(id)),
        resolution,
        idempotent: false
      }
    })
  }

  /**
   * 批量解决：逐条独立处理。
   *
   * 刻意**不**包成一个事务：一条失败（比如冲突已被别的窗口解决）不该把其他条回滚，
   * 也不该阻止后面的条目继续。调用方拿到逐条结果，自己决定怎么展示。
   */
  function localResolveMany({ ids, resolution } = {}) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw remoteError('INVALID_SYNC_REQUEST', 'ids 必须是非空数组')
    }
    const resolved = []
    const failed = []
    for (const id of ids) {
      try {
        resolved.push(localResolve({ id, resolution }))
      } catch (error) {
        failed.push({
          id: String(id),
          reason: String((error && error.message) || error),
          code: error && error.code ? error.code : undefined
        })
      }
    }
    return { ok: failed.length === 0, resolved, failed, total: ids.length }
  }

  return {
    status,
    pull,
    acquireLease,
    push,
    listConflicts,
    resolveConflict,
    localConflicts,
    localResolve,
    localResolveMany
  }
}

module.exports = { createSyncService }
