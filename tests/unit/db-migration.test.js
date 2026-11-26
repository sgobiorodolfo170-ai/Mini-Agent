// 旧库升级路径的回归测试。
// 背景：曾经把 `CREATE INDEX idx_conv_parent ON conversations(parent_id)` 放进 SCHEMA_SQL，
// 而 SCHEMA_SQL 在补列之前执行，导致真实 v3 库升级时直接抛 `no such column: parent_id`，
// 应用启动即失败。`:memory:` 每次都按最新建表语句新建，覆盖不到这条路径，所以这里
// 手工造一个 v3 形态的库文件再走 migrate。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import dbm from '../../electron/store/db'
import repos from '../../electron/store/repos'

let dir
let dbPath

// v3 时代的表结构（只保留迁移逻辑会读写的列，其余列由 SCHEMA_SQL 的 IF NOT EXISTS 补齐）
const V3_SQL = `
CREATE TABLE kbs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  embed_source TEXT NOT NULL DEFAULT 'remote',
  embed_provider_id TEXT,
  embed_model TEXT,
  embed_quant TEXT,
  dim INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '新会话',
  pinned INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT,
  model TEXT,
  system_prompt TEXT,
  context_policy TEXT NOT NULL DEFAULT '{}',
  project_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  max_steps INTEGER NOT NULL DEFAULT 15,
  steps_used INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
PRAGMA user_version = 3;
`

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-migrate-'))
  dbPath = path.join(dir, 'miniagent.db')
  dbm.close()
  const { DatabaseSync } = require('node:sqlite')
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(V3_SQL)
  legacy
    .prepare(
      'INSERT INTO conversations (id, title, created_at, updated_at, project_id) VALUES (?,?,?,?,?)'
    )
    .run('c-legacy', '老会话', 1, 2, 'p1')
  legacy
    .prepare('INSERT INTO agent_runs (id, conversation_id, goal, started_at) VALUES (?,?,?,?)')
    .run('r-legacy', 'c-legacy', '老目标', 3)
  legacy.close()
})

afterEach(() => {
  dbm.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('旧库迁移', () => {
  it('v3 库能升级到最新版本并保留既有数据', () => {
    const db = dbm.open(dbPath)

    expect(db.prepare('PRAGMA user_version').get().user_version).toBe(dbm.SCHEMA_VERSION)

    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get('c-legacy')
    expect(conv.title).toBe('老会话')
    expect(conv.project_id).toBe('p1')
    // 新增列带默认值，旧行自动归为人工会话
    expect(conv.origin).toBe('user')
    expect(conv.parent_id).toBeNull()
    expect(conv.created_by_run).toBeNull()
    // v7 新增权限列使用当前默认值；v20 迁移旧权限枚举，v21 增加任务清单
    expect(conv.permission).toBe('autonomous')

    const run = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get('r-legacy')
    expect(run.goal).toBe('老目标')
    expect(run.acceptance_status).toBe('not_required')
    expect(run.status).toBe('stopped')
    expect(run.finished_reason).toBe('legacy_unrecoverable')
    expect(run.version).toBe(2)
    // v10：图/工作区/恢复字段带默认值，旧 Run 不受影响
    expect(run.graph_id).toBeNull()
    expect(run.node_key).toBeNull()
    expect(run.workspace_json).toBeNull()
    expect(run.resume_count).toBe(0)
    expect(run.todo_json).toBeNull()
    const kb = db.prepare('SELECT * FROM kbs LIMIT 1').get()
    expect(kb).toBeUndefined()
    expect(
      db
        .prepare('PRAGMA table_info(kbs)')
        .all()
        .map((column) => column.name)
    ).toEqual(expect.arrayContaining(['project_id', 'kind', 'root_path']))

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .all()
      .map((r) => r.name)
    expect(indexes).toContain('idx_conv_parent')
  })

  it('v19 权限枚举迁移到新四级且保留确认强度', () => {
    const migrationPath = path.join(dir, 'v19.db')
    const db = dbm.open(migrationPath)
    const expected = { default: 'plan', readonly: 'confirm', autonomous: 'confirm', full: 'full' }
    for (const legacy of Object.keys(expected)) {
      const conversation = repos.createConversation(db, { title: legacy, permission: 'autonomous' })
      repos.updateConversation(db, conversation.id, { permission: legacy })
      const run = repos.createRun(db, {
        conversationId: conversation.id,
        goal: legacy,
        status: 'queued'
      })
      db.prepare('UPDATE agent_runs SET run_spec_json=?, mandate_json=? WHERE id=?').run(
        JSON.stringify({ version: 1, permission: legacy }),
        JSON.stringify({ permissionMode: legacy }),
        run
      )
      db.prepare('UPDATE conversations SET permission=? WHERE id=?').run(legacy, conversation.id)
    }
    db.exec('PRAGMA user_version = 19')
    dbm.close()

    const migrated = dbm.open(migrationPath)
    for (const [legacy, next] of Object.entries(expected)) {
      const conversation = migrated.prepare('SELECT * FROM conversations WHERE title=?').get(legacy)
      expect(conversation.permission).toBe(next)
      const run = migrated
        .prepare('SELECT * FROM agent_runs WHERE conversation_id=?')
        .get(conversation.id)
      expect(JSON.parse(run.run_spec_json).permission).toBe(next)
      expect(JSON.parse(run.mandate_json).permissionMode).toBe(next)
    }
  })

  it('迁移后再次打开是幂等的', () => {
    dbm.open(dbPath)
    dbm.close()
    const db = dbm.open(dbPath)
    expect(db.prepare('PRAGMA user_version').get().user_version).toBe(dbm.SCHEMA_VERSION)
    expect(db.prepare('SELECT COUNT(*) AS c FROM conversations').get().c).toBe(1)
  })
})
