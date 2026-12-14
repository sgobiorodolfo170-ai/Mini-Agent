const fs = require('fs')
const path = require('path')

const { RUN_SCHEMA, recoverRuns } = require('./run-storage')
const { LEGACY_PERMISSION_MODES } = require('../main/agent/permission')
const SCHEMA_VERSION = 28

// 任务图 / 集群计划 / 检查点表。v19 曾把这组建表语句追加进已发布的 v10 迁移块，
// 已经升到 v10+ 的旧库会整块跳过（user_version 正常但表不存在），
// v28 再幂等执行一次补齐，供旧库修复。
const CLUSTER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS run_graphs (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT,
  conversation_id TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS run_dependencies (
  run_id TEXT NOT NULL,
  depends_on_run_id TEXT NOT NULL,
  PRIMARY KEY (run_id, depends_on_run_id)
);
CREATE TABLE IF NOT EXISTS cluster_plans (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  spec_json TEXT NOT NULL,
  etag TEXT NOT NULL,
  request_key TEXT,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  graph_id TEXT,
  UNIQUE(parent_run_id, request_key)
);
CREATE TABLE IF NOT EXISTS run_checkpoints (
  run_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL,
  step INTEGER NOT NULL DEFAULT 0,
  messages_json TEXT NOT NULL,
  pending_tools_json TEXT,
  steps_used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_graph ON agent_runs(graph_id);
CREATE INDEX IF NOT EXISTS idx_run_deps_dep ON run_dependencies(depends_on_run_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_call ON agent_tool_calls(run_id, call_id);
`

// 设计画布表（v23）。抽成常量供启动自愈复用。
const CANVAS_SCHEMA_SQL = `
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
`

// 设备同步表（v18）。只含建表与普通索引，触发器与基线回填仍留在迁移块里。
const SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL,
  payload TEXT,
  base_version INTEGER,
  new_version INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_applied (
  change_id TEXT PRIMARY KEY,
  source_device_id TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_cursors (
  device_id TEXT NOT NULL,
  peer_device_id TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, peer_device_id)
);
CREATE TABLE IF NOT EXISTS sync_leases (
  conversation_id TEXT PRIMARY KEY,
  owner_device_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_conflicts (
  id TEXT PRIMARY KEY,
  change_id TEXT NOT NULL,
  source_device_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  local_payload TEXT,
  remote_payload TEXT NOT NULL,
  op TEXT NOT NULL,
  base_version INTEGER,
  new_version INTEGER,
  lease_epoch INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  reason TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_active_seq
  ON messages(conversation_id,seq) WHERE deleted_at IS NULL;
`

// 全文检索表（v17）。虚拟表缺索引时按需重建（rebuild 由自愈逻辑单独触发）。
const SEARCH_SCHEMA_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content, tool_calls, content='messages', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid,content,tool_calls) VALUES(new.rowid,new.content,new.tool_calls);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts,rowid,content,tool_calls)
  VALUES('delete',old.rowid,old.content,old.tool_calls);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts,rowid,content,tool_calls)
  VALUES('delete',old.rowid,old.content,old.tool_calls);
  INSERT INTO messages_fts(rowid,content,tool_calls) VALUES(new.rowid,new.content,new.tool_calls);
END;
`

// 启动自愈的必需表清单：历史上把新表语句追加进已发布的迁移块，会让「版本号已到位、
// 表却没建」的旧库跳过整块。open() 会核对这份清单并幂等补建。
const REQUIRED_TABLES = [
  'settings',
  'providers',
  'api_keys',
  'key_events',
  'conversations',
  'messages',
  'kbs',
  'kb_documents',
  'kb_chunks',
  'kb_embeddings',
  'projects',
  'agent_runs',
  'agent_tool_calls',
  'graph_node_requests',
  'remote_devices',
  'remote_pairing_tickets',
  'remote_sessions',
  'remote_device_grants',
  'remote_events',
  'remote_event_state',
  'remote_commands',
  'agent_approvals',
  'remote_run_controls',
  'remote_audit_logs',
  'run_dispatch_requests',
  'run_events',
  'run_graphs',
  'run_dependencies',
  'cluster_plans',
  'run_checkpoints',
  'sync_changes',
  'sync_applied',
  'sync_cursors',
  'sync_leases',
  'sync_conflicts',
  'canvas_docs',
  'canvas_ops',
  'canvas_registry'
]

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'chat_completions',
  rotation_strategy TEXT NOT NULL DEFAULT 'failover',
  probe_interval_min INTEGER NOT NULL DEFAULT 30,
  probe_model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  models TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id),
  label TEXT NOT NULL DEFAULT '',
  secret_enc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  cooldown_until INTEGER,
  rate_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  last_error TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS key_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  api_key_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  result TEXT NOT NULL,
  detail TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  workspace_verify_command TEXT,
  workspace_conflict_strategy TEXT NOT NULL DEFAULT 'manual',
  context_budget_chars INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '新会话',
  pinned INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT,
  model TEXT,
  system_prompt TEXT,
  context_policy TEXT NOT NULL DEFAULT '{}',
  project_id TEXT,
  permission TEXT NOT NULL DEFAULT 'autonomous',
  origin TEXT NOT NULL DEFAULT 'user',
  parent_id TEXT,
  created_by_run TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  tool_calls TEXT,
  attachments TEXT,
  meta TEXT,
  status TEXT NOT NULL DEFAULT 'done',
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS kbs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  embed_source TEXT NOT NULL DEFAULT 'remote',
  embed_provider_id TEXT,
  embed_model TEXT,
  embed_quant TEXT,
  dim INTEGER,
  project_id TEXT,
  kind TEXT NOT NULL DEFAULT 'document',
  root_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS kb_documents (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  mime TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  hash TEXT NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS kb_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  kb_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  heading_path TEXT,
  text TEXT NOT NULL,
  token_count INTEGER
);
CREATE TABLE IF NOT EXISTS kb_embeddings (
  chunk_id TEXT PRIMARY KEY REFERENCES kb_chunks(id) ON DELETE CASCADE,
  kb_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  embedding BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  max_steps INTEGER NOT NULL DEFAULT 15,
  steps_used INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS agent_tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  confirmed_by TEXT NOT NULL,
  result TEXT,
  error TEXT,
  duration_ms INTEGER,
  at INTEGER NOT NULL,
  policy_rule_id TEXT,
  policy_decision TEXT,
  parse_status TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON kb_chunks(document_id);
CREATE INDEX IF NOT EXISTS idx_emb_kb ON kb_embeddings(kb_id);
`

function columnExists(db, table, col) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((r) => r.name === col)
}

function tableNameSet(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')")
      .all()
      .map((row) => row.name)
  )
}

// 启动自愈：user_version 正常但表缺失时幂等补建。
// 触发场景：历史版本把新表语句追加进已发布的迁移块，旧库整块跳过（见 CLUSTER_SCHEMA_SQL）。
function healSchema(db) {
  const before = tableNameSet(db)
  const missing = REQUIRED_TABLES.filter((name) => !before.has(name))
  const ftsMissing = !before.has('messages_fts')
  if (!missing.length && !ftsMissing) return []
  for (const sql of [
    SCHEMA_SQL,
    require('../main/remote/schema').REMOTE_SCHEMA_SQL,
    RUN_SCHEMA,
    CLUSTER_SCHEMA_SQL,
    SYNC_SCHEMA_SQL,
    CANVAS_SCHEMA_SQL,
    SEARCH_SCHEMA_SQL
  ]) {
    db.exec(sql)
  }
  // 全文索引刚建出来是空的，按 messages 重建一次；已有索引不做重建，避免每次启动扫全表。
  if (ftsMissing) db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
  const after = tableNameSet(db)
  const stillMissing = REQUIRED_TABLES.filter((name) => !after.has(name))
  if (stillMissing.length) {
    throw new Error(`数据库结构自愈失败，仍缺少表：${stillMissing.join('、')}`)
  }
  return ftsMissing ? [...missing, 'messages_fts'] : missing
}

function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get()
  const current = Number(row && row.user_version) || 0
  if (current < SCHEMA_VERSION) {
    db.exec(SCHEMA_SQL)
    // v1 → v2:知识库支持本地嵌入（onnxruntime）。旧库的既有知识库视为远程嵌入来源。
    if (!columnExists(db, 'kbs', 'embed_source')) {
      db.exec("ALTER TABLE kbs ADD COLUMN embed_source TEXT NOT NULL DEFAULT 'remote'")
    }
    if (!columnExists(db, 'kbs', 'embed_quant')) {
      db.exec('ALTER TABLE kbs ADD COLUMN embed_quant TEXT')
    }
    // v2 → v3:项目工作目录。会话可归入项目，Agent 命令在项目目录内执行。
    if (!columnExists(db, 'conversations', 'project_id')) {
      db.exec('ALTER TABLE conversations ADD COLUMN project_id TEXT')
    }
    // v3 → v4:Agent 会话管理。origin 区分人工会话(user)与 Agent 创建的子会话(agent)，
    // parent_id / created_by_run 记录派生关系，便于按运行回溯与级联查看。
    if (!columnExists(db, 'conversations', 'origin')) {
      db.exec("ALTER TABLE conversations ADD COLUMN origin TEXT NOT NULL DEFAULT 'user'")
    }
    if (!columnExists(db, 'conversations', 'parent_id')) {
      db.exec('ALTER TABLE conversations ADD COLUMN parent_id TEXT')
    }
    if (!columnExists(db, 'conversations', 'created_by_run')) {
      db.exec('ALTER TABLE conversations ADD COLUMN created_by_run TEXT')
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_conv_parent ON conversations(parent_id)')
    // v4 → v5:任务级关系模型（方案四）。关系/授权/验收/追踪归属于一次 Run，
    // conversations 只保留上下文与展示用的 parent_id，不承担任务控制语义。
    if (!columnExists(db, 'agent_runs', 'parent_run_id')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN parent_run_id TEXT')
    }
    if (!columnExists(db, 'agent_runs', 'control_mode')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN control_mode TEXT')
    }
    if (!columnExists(db, 'agent_runs', 'mandate_json')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN mandate_json TEXT')
    }
    if (!columnExists(db, 'agent_runs', 'acceptance_policy')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN acceptance_policy TEXT')
    }
    if (!columnExists(db, 'agent_runs', 'acceptance_status')) {
      db.exec(
        "ALTER TABLE agent_runs ADD COLUMN acceptance_status TEXT NOT NULL DEFAULT 'not_required'"
      )
    }
    if (!columnExists(db, 'agent_runs', 'acceptance_result')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN acceptance_result TEXT')
    }
    if (!columnExists(db, 'agent_runs', 'trace_id')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN trace_id TEXT')
    }
    if (!columnExists(db, 'agent_runs', 'idempotency_key')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN idempotency_key TEXT')
    }
    if (!columnExists(db, 'agent_runs', 'version')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN version INTEGER NOT NULL DEFAULT 1')
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_parent_run_id ON agent_runs(parent_run_id)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_trace_id ON agent_runs(trace_id)')
    // 幂等键唯一：同一 key 最多对应一个 Run（NULL 不受约束）
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_idempotency_key ON agent_runs(idempotency_key) WHERE idempotency_key IS NOT NULL'
    )
    // v5 → v6:项目支持置顶（置顶的项目分组排在项目区最前）
    if (!columnExists(db, 'projects', 'pinned')) {
      db.exec('ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
    }
    // v6 → v7:权限分级四级。会话记忆上次权限级别，切回会话时恢复。
    // 列默认值 autonomous 只服务此后新建的会话；补列时既有会话一律置为 confirm
    //（当时的各模式都是逐次确认，落地方案 D7），避免升级后免确认改文件。
    if (!columnExists(db, 'conversations', 'permission')) {
      db.exec("ALTER TABLE conversations ADD COLUMN permission TEXT NOT NULL DEFAULT 'autonomous'")
      db.exec("UPDATE conversations SET permission='confirm'")
    }
    // v7 → v8：局域网远程控制、持久审批与事件恢复。先完成旧列迁移再建远程索引。
    require('../main/remote/schema').REMOTE_SCHEMA_SQL
    db.exec(require('../main/remote/schema').REMOTE_SCHEMA_SQL)
    if (current < 9) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        for (const [name, type] of Object.entries({
          submitted_at: 'INTEGER',
          claimed_at: 'INTEGER',
          finished_reason: 'TEXT',
          user_message_id: 'TEXT',
          assistant_message_id: 'TEXT',
          transfer_to_run_id: 'TEXT',
          run_spec_json: 'TEXT'
        })) {
          if (!columnExists(db, 'agent_runs', name))
            db.exec(`ALTER TABLE agent_runs ADD COLUMN ${name} ${type}`)
        }
        for (const [column, role, key] of [
          ['user_message_id', 'user', 'runId'],
          ['assistant_message_id', 'assistant', 'agentRunId']
        ]) {
          db.exec(`UPDATE agent_runs SET ${column}=(SELECT CASE WHEN COUNT(*)=1 THEN MAX(m.id) END
            FROM messages m WHERE m.conversation_id=agent_runs.conversation_id AND m.role='${role}'
              AND json_extract(CASE WHEN json_valid(m.meta) THEN m.meta END,'$.${key}')=agent_runs.id)`)
        }
        db.exec(`UPDATE agent_runs SET transfer_to_run_id=(SELECT CASE WHEN COUNT(*)=1 THEN MAX(child.id) END
          FROM agent_runs child WHERE child.parent_run_id=agent_runs.id AND child.control_mode='transferred')
          WHERE status='transferred'`)
        db.exec(RUN_SCHEMA)
        db.exec(`PRAGMA user_version = 9`)
      })
    }
    if (current < 10) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        for (const [table, columns] of Object.entries({
          agent_runs: {
            graph_id: 'TEXT',
            node_key: 'TEXT',
            workspace_json: 'TEXT',
            resume_count: 'INTEGER NOT NULL DEFAULT 0'
          },
          agent_tool_calls: {
            call_id: 'TEXT',
            status: "TEXT NOT NULL DEFAULT 'done'",
            started_at: 'INTEGER',
            finished_at: 'INTEGER'
          },
          projects: {
            workspace_mode: "TEXT NOT NULL DEFAULT 'worktree'",
            workspace_auto_merge: 'INTEGER NOT NULL DEFAULT 1'
          }
        })) {
          for (const [name, type] of Object.entries(columns)) {
            if (!columnExists(db, table, name))
              db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
          }
        }
        db.exec(CLUSTER_SCHEMA_SQL)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 11) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'projects', 'workspace_verify_command')) {
          db.exec('ALTER TABLE projects ADD COLUMN workspace_verify_command TEXT')
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 12) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'agent_runs', 'retry_of_run_id')) {
          db.exec('ALTER TABLE agent_runs ADD COLUMN retry_of_run_id TEXT')
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_retry_of ON agent_runs(retry_of_run_id)')
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 13) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'projects', 'workspace_conflict_strategy')) {
          db.exec(
            "ALTER TABLE projects ADD COLUMN workspace_conflict_strategy TEXT NOT NULL DEFAULT 'manual'"
          )
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 14) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'kbs', 'project_id')) {
          db.exec('ALTER TABLE kbs ADD COLUMN project_id TEXT')
        }
        if (!columnExists(db, 'kbs', 'kind')) {
          db.exec("ALTER TABLE kbs ADD COLUMN kind TEXT NOT NULL DEFAULT 'document'")
        }
        if (!columnExists(db, 'kbs', 'root_path')) {
          db.exec('ALTER TABLE kbs ADD COLUMN root_path TEXT')
        }
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_kbs_project_workspace
          ON kbs(project_id) WHERE project_id IS NOT NULL AND kind='workspace' AND deleted_at IS NULL`)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 15) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'run_graphs', 'layout_json')) {
          db.exec('ALTER TABLE run_graphs ADD COLUMN layout_json TEXT')
        }
        if (!columnExists(db, 'run_graphs', 'viewport_json')) {
          db.exec('ALTER TABLE run_graphs ADD COLUMN viewport_json TEXT')
        }
        if (!columnExists(db, 'run_graphs', 'layout_revision')) {
          db.exec('ALTER TABLE run_graphs ADD COLUMN layout_revision INTEGER NOT NULL DEFAULT 0')
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 16) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS graph_node_requests (
          graph_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (graph_id, client_id)
        )`)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 17) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        db.exec(SEARCH_SCHEMA_SQL)
        db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 18) {
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        db.exec(SYNC_SCHEMA_SQL)
        db.exec(
          "INSERT OR IGNORE INTO settings(key,value) VALUES('syncDeviceId',json_quote(lower(hex(randomblob(16)))))"
        )
        const guard =
          "(SELECT json_extract(value,'$') FROM settings WHERE key='syncApplying') IS NULL"
        const device =
          "COALESCE((SELECT json_extract(value,'$') FROM settings WHERE key='syncDeviceId'),'local')"
        for (const [table, idColumn] of [
          ['projects', 'id'],
          ['conversations', 'id'],
          ['messages', 'id']
        ]) {
          const columns = db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map((row) => row.name)
          const payload = (prefix) =>
            `json_object(${columns.map((column) => `'${column}',${prefix}.${column}`).join(',')})`
          const versionColumn = columns.includes('updated_at') ? 'updated_at' : null
          const baseVersion = versionColumn ? `old.${versionColumn}` : 'NULL'
          const newVersion = versionColumn ? `new.${versionColumn}` : 'NULL'
          db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_ai AFTER INSERT ON ${table}
            WHEN ${guard} BEGIN
              INSERT INTO sync_changes(change_id,device_id,entity,entity_id,op,payload,base_version,new_version,created_at)
              VALUES(lower(hex(randomblob(16))),${device},'${table}',new.${idColumn},'insert',${payload('new')},NULL,${newVersion},unixepoch()*1000);
            END`)
          db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_au AFTER UPDATE ON ${table}
            WHEN ${guard} BEGIN
              INSERT INTO sync_changes(change_id,device_id,entity,entity_id,op,payload,base_version,new_version,created_at)
              VALUES(lower(hex(randomblob(16))),${device},'${table}',new.${idColumn},'update',${payload('new')},${baseVersion},${newVersion},unixepoch()*1000);
            END`)
          db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_ad AFTER DELETE ON ${table}
            WHEN ${guard} BEGIN
              INSERT INTO sync_changes(change_id,device_id,entity,entity_id,op,payload,base_version,new_version,created_at)
              VALUES(lower(hex(randomblob(16))),${device},'${table}',old.${idColumn},'delete',${payload('old')},${baseVersion},NULL,unixepoch()*1000);
            END`)
          const baselinePayload = `json_object(${columns
            .map((column) => `'${column}',${column}`)
            .join(',')})`
          db.exec(`INSERT INTO sync_changes(change_id,device_id,entity,entity_id,op,payload,base_version,new_version,created_at)
            SELECT lower(hex(randomblob(16))),${device},'${table}',${idColumn},'insert',${baselinePayload},NULL,${versionColumn || 'NULL'},unixepoch()*1000
            FROM ${table}`)
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 20) {
      // 恢复 8fb355b 的 v20 原义：任务列表列（按列是否存在判断，幂等）。
      // 权限枚举迁移不再嵌在这里（v20 已被上一提交用掉，会导致 v20 的库跳过迁移），
      // 改为独立的 v21 步，见落地方案 §5.6。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'agent_runs', 'todo_json')) {
          db.exec('ALTER TABLE agent_runs ADD COLUMN todo_json TEXT')
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 21) {
      // v21：权限枚举迁移（default → confirm、readonly → plan、autonomous → confirm、
      // full → autonomous）。映射保持确认强度不放大：旧 autonomous 本就逐次确认；
      // 旧 full（写免确认、命令与破坏性确认）与新 autonomous 等价（落地方案 D3/D5）。
      // CASE 由 LEGACY_PERMISSION_MODES 生成，default/readonly 的映射只维护一处。
      const { transaction } = require('../main/remote/protocol')
      const mapping = {
        ...LEGACY_PERMISSION_MODES,
        autonomous: 'confirm',
        full: 'autonomous'
      }
      const caseSql = Object.entries(mapping)
        .map(([from, to]) => `WHEN '${from}' THEN '${to}'`)
        .join(' ')
      const inList = Object.keys(mapping)
        .map((from) => `'${from}'`)
        .join(',')
      transaction(db, () => {
        db.exec(`
          UPDATE conversations SET permission=CASE permission
            ${caseSql}
            ELSE permission END
          WHERE permission IN (${inList});
          UPDATE agent_runs SET run_spec_json=json_set(run_spec_json,'$.permission',
            CASE json_extract(run_spec_json,'$.permission')
              ${caseSql}
              ELSE json_extract(run_spec_json,'$.permission') END)
          WHERE json_valid(run_spec_json) AND json_extract(run_spec_json,'$.permission')
            IN (${inList});
          UPDATE agent_runs SET mandate_json=json_set(mandate_json,'$.permissionMode',
            CASE json_extract(mandate_json,'$.permissionMode')
              ${caseSql}
              ELSE json_extract(mandate_json,'$.permissionMode') END)
          WHERE json_valid(mandate_json) AND json_extract(mandate_json,'$.permissionMode')
            IN (${inList});
        `)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 22) {
      // v22：命令沙箱审计字段（阶段 2）。run_command 真实以沙箱账号执行的行记 1，
      // 桌面/远程审计可区分「沙箱内执行」与普通执行（引入方案 §3.5）。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'agent_tool_calls', 'sandbox')) {
          db.exec('ALTER TABLE agent_tool_calls ADD COLUMN sandbox INTEGER NOT NULL DEFAULT 0')
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 23) {
      // v23：设计画布（Onlook 引入方案 P1）。文档存 JSON 快照 + 增量操作日志；
      // 注册表把项目映射到文档，并保存画布视图状态（当前页、相机）。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        db.exec(CANVAS_SCHEMA_SQL)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 24) {
      // v24：同步冲突记录"为什么失败"（row_missing / version_mismatch / row_exists /
      // sequence_exists）。原先原因只在内存里，界面只能显示 op，用户看不懂该保留哪边。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'sync_conflicts', 'reason')) {
          db.exec('ALTER TABLE sync_conflicts ADD COLUMN reason TEXT')
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 25) {
      // v25：命令策略审计字段 + 审批作用域。旧审批按 once 处理。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        for (const [name, type] of Object.entries({
          policy_rule_id: 'TEXT',
          policy_decision: 'TEXT',
          parse_status: 'TEXT'
        })) {
          if (!columnExists(db, 'agent_tool_calls', name)) {
            db.exec(`ALTER TABLE agent_tool_calls ADD COLUMN ${name} ${type}`)
          }
        }
        for (const [name, definition] of Object.entries({
          scope: "TEXT NOT NULL DEFAULT 'once'",
          scope_key: 'TEXT',
          project_id: 'TEXT',
          revoked_at: 'INTEGER'
        })) {
          if (!columnExists(db, 'agent_approvals', name)) {
            db.exec(`ALTER TABLE agent_approvals ADD COLUMN ${name} ${definition}`)
          }
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 26) {
      // v26：供应商可选接口协议。旧供应商保持 Chat Completions，避免升级后请求路径变化。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'providers', 'protocol')) {
          db.exec(
            "ALTER TABLE providers ADD COLUMN protocol TEXT NOT NULL DEFAULT 'chat_completions'"
          )
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 27) {
      // v27：项目级上下文预算。历史消息预算不再是模型参数，而是 Agent/项目运行策略。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        if (!columnExists(db, 'projects', 'context_budget_chars')) {
          db.exec('ALTER TABLE projects ADD COLUMN context_budget_chars INTEGER')
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    if (current < 28) {
      // v28：补齐被追加进 v10 迁移块的任务图/集群计划/检查点表。
      // v19 追加建表时 SCHEMA_VERSION 已到 19，已升到 v10+ 的旧库不会重跑 v10 块，
      // 于是出现 user_version 正常但 cluster_plans 不存在（agent:plan:list 报错）。
      const { transaction } = require('../main/remote/protocol')
      transaction(db, () => {
        db.exec(CLUSTER_SCHEMA_SQL)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
  }
  // 版本号到位但表缺失（历史迁移块被跳过等）：启动时幂等补建，避免运行期才报 no such table。
  const healed = healSchema(db)
  if (healed.length) {
    console.warn(`[db] 启动自愈：已补齐缺失表 ${healed.join('、')}`)
  }
}
// duplication in test runners (vite-node externalization) — in production the
// main process is a single realm anyway.
function open(dbPath) {
  if (globalThis.__miniagentDB) return globalThis.__miniagentDB
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  recoverRuns(db)
  globalThis.__miniagentDB = db
  globalThis.__miniagentDBInfo = { path: dbPath, driver: 'node:sqlite' }
  return db
}

function get() {
  if (!globalThis.__miniagentDB) throw new Error('database not opened')
  return globalThis.__miniagentDB
}

function close() {
  if (globalThis.__miniagentDB) {
    globalThis.__miniagentDB.close()
    globalThis.__miniagentDB = null
    globalThis.__miniagentDBInfo = null
  }
}

function info() {
  return globalThis.__miniagentDBInfo
}

module.exports = { open, get, close, info, SCHEMA_VERSION, SCHEMA_SQL, columnExists }
