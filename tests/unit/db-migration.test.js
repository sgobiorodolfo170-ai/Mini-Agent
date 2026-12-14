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
    // v7 补列：既有会话一律置为 confirm（当时各模式均逐次确认，落地方案 D7）；
    // v20 恢复 todo_json 原义，v21 独立迁移旧权限枚举
    expect(conv.permission).toBe('confirm')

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

  // 旧枚举 → 新四级（保持确认强度不放大，落地方案 D3/D5）
  const LEGACY_PERMISSION_EXPECTED = {
    default: 'confirm',
    readonly: 'plan',
    autonomous: 'confirm',
    full: 'autonomous'
  }

  // 造一个停在指定版本的库，会话/运行规格/mandate 都带旧枚举。
  // v19 与 v20 两个起点都必须跑 v21 枚举迁移（v20 曾被跳过，落地方案 3.1 问题 1）。
  function seedLegacyPermissions(dbPath, version) {
    const db = dbm.open(dbPath)
    for (const legacy of Object.keys(LEGACY_PERMISSION_EXPECTED)) {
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
    db.exec(`PRAGMA user_version = ${version}`)
    dbm.close()
    return dbm.open(dbPath)
  }

  it.each([19, 20])('v%d 权限枚举迁移到新四级且保留确认强度', (version) => {
    const migrated = seedLegacyPermissions(path.join(dir, `v${version}.db`), version)
    for (const [legacy, next] of Object.entries(LEGACY_PERMISSION_EXPECTED)) {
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

  // v19 曾把任务图/集群计划/检查点表追加进已发布的 v10 迁移块，已升到 v10+ 的旧库
  // 会整块跳过，留下「版本号正常但表不存在」的库（agent:plan:list 直接报错）。
  it('v27 库缺少集群计划相关表时幂等补齐', () => {
    dbm.open(dbPath)
    const legacy = dbm.get()
    legacy.exec(`
      DROP TABLE IF EXISTS cluster_plans;
      DROP TABLE IF EXISTS run_graphs;
      DROP TABLE IF EXISTS run_dependencies;
      DROP TABLE IF EXISTS run_checkpoints;
      PRAGMA user_version = 27;
    `)
    dbm.close()

    const migrated = dbm.open(dbPath)
    const tables = migrated
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name)
    expect(tables).toEqual(
      expect.arrayContaining(['cluster_plans', 'run_graphs', 'run_dependencies', 'run_checkpoints'])
    )
    expect(migrated.prepare('PRAGMA user_version').get().user_version).toBe(dbm.SCHEMA_VERSION)
    // 表可用：plan 列表查询不再抛 no such table
    expect(() => migrated.prepare('SELECT * FROM cluster_plans').all()).not.toThrow()
  })

  // 启动自愈：版本号已到位但表缺失（历史迁移块被跳过/库被异常修改）时自动补建。
  it('版本号已是最新但表缺失时启动自愈补表，并保留既有数据', () => {
    const db = dbm.open(dbPath)
    const conversation = repos.createConversation(db, { title: '自愈保留会话' })
    db.exec('DROP TABLE IF EXISTS canvas_docs')
    db.exec('DROP TABLE IF EXISTS sync_leases')
    db.exec(`PRAGMA user_version = ${dbm.SCHEMA_VERSION}`)
    dbm.close()

    const healed = dbm.open(dbPath)
    const tables = healed
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name)
    expect(tables).toEqual(expect.arrayContaining(['canvas_docs', 'sync_leases']))
    const kept = healed.prepare('SELECT title FROM conversations WHERE id=?').get(conversation.id)
    expect(kept.title).toBe('自愈保留会话')
  })
})
