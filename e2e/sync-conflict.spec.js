import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

let ctx
let page
let projectDir
let project

beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.win
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-sync-conflict-'))
  project = await page.evaluate(
    (dir) => window.api.projects.create({ name: '冲突验收', path: dir }),
    projectDir
  )
})

afterEach(async () => {
  expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  await closeApp(ctx.electronApp, ctx.mock)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(projectDir, { recursive: true, force: true })
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
})

/**
 * 冲突是"远端推送撞上本地改动"才产生的。E2E 里直接在库中造一条，
 * 聚焦"界面能不能看到、能不能处理"——推送链路本身已有单测覆盖。
 *
 * 必须复用主进程已打开的那条连接（globalThis.__miniagentDB）：另开一个连接
 * 会与 WAL 抢锁，在 Windows 上偶发 SQLITE_BUSY。
 */
async function seedConflict() {
  return ctx.electronApp.evaluate(
    (_electron, { projectId }) => {
      const db = globalThis.__miniagentDB
      if (!db) throw new Error('主进程数据库未初始化')
      const now = Date.now()
      db.prepare(
        'INSERT OR IGNORE INTO projects(id,name,path,created_at,updated_at) VALUES(?,?,?,?,?)'
      ).run(projectId, '本地名', 'C:/local', now - 1000, 10)
      db.prepare('UPDATE projects SET name=?, updated_at=? WHERE id=?').run('本地名', 10, projectId)
      const id = 'conflict-e2e-1'
      db.prepare('DELETE FROM sync_conflicts WHERE id=?').run(id)
      db.prepare(
        `INSERT INTO sync_conflicts(id,change_id,source_device_id,entity,entity_id,local_payload,
       remote_payload,op,base_version,new_version,lease_epoch,status,reason,created_at,resolved_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
      ).run(
        id,
        'change-e2e-1',
        'device-remote',
        'projects',
        projectId,
        JSON.stringify({ id: projectId, name: '本地名', updated_at: 10 }),
        JSON.stringify({ id: projectId, name: '远端名', updated_at: 20 }),
        'update',
        10,
        20,
        null,
        'open',
        'version_mismatch',
        now
      )
      return id
    },
    { projectId: project.id }
  )
}

async function openRemote() {
  await page.getByTestId('nav-remote').click()
  await page.getByTestId('remote-sync-toggle').waitFor({ timeout: 15000 })
}

describe('同步冲突：界面可见可处理', () => {
  it('列出冲突、显示可读原因，并能保留本地', async () => {
    const conflictId = await seedConflict()
    await openRemote()

    const card = page.getByTestId(`sync-conflict-${conflictId}`)
    await card.waitFor({ timeout: 15000 })
    // 原因说人话，而不是机器码
    expect(await card.textContent()).toContain('两边都改过同一条')
    expect(await card.textContent()).toContain('项目元数据')

    await page.getByTestId(`sync-conflict-local-${conflictId}`).click()
    // 二次确认
    await page.getByRole('button', { name: '保留本地' }).last().click()

    await page
      .getByTestId(`sync-conflict-${conflictId}`)
      .waitFor({ state: 'detached', timeout: 15000 })
    const after = await page.evaluate(() => window.api.sync.conflicts())
    expect(after.conflicts).toEqual([])
    const name = await page.evaluate(async (id) => {
      const list = await window.api.projects.list()
      return (list.find((item) => item.id === id) || {}).name
    }, project.id)
    expect(name).toBe('本地名')
  }, 150000)

  it('采用远端会覆盖本地内容', async () => {
    const conflictId = await seedConflict()
    await openRemote()
    await page.getByTestId(`sync-conflict-${conflictId}`).waitFor({ timeout: 15000 })

    await page.getByTestId(`sync-conflict-remote-${conflictId}`).click()
    await page.getByRole('button', { name: '采用远端' }).last().click()
    await page
      .getByTestId(`sync-conflict-${conflictId}`)
      .waitFor({ state: 'detached', timeout: 15000 })

    const name = await page.evaluate(async (id) => {
      await window.api.projects.reload?.()
      const list = await window.api.projects.list()
      return (list.find((item) => item.id === id) || {}).name
    }, project.id)
    expect(name).toBe('远端名')
  }, 150000)

  it('没有冲突时给出「检查冲突」入口，而不是空白', async () => {
    await openRemote()
    const refresh = page.getByTestId('sync-conflicts-refresh')
    await refresh.waitFor({ timeout: 15000 })
    expect(await refresh.textContent()).toContain('检查冲突')
  }, 90000)

  it('全部采用远端：一次处理多条', async () => {
    // 造两条冲突（不同项目），确认批量不是只处理第一条
    const second = await page.evaluate(
      (dir) => window.api.projects.create({ name: '冲突验收 2', path: dir }),
      projectDir
    )
    await seedConflict()
    await ctx.electronApp.evaluate(
      (_electron, { projectId }) => {
        const db = globalThis.__miniagentDB
        const now = Date.now()
        db.prepare(
          'INSERT OR IGNORE INTO projects(id,name,path,created_at,updated_at) VALUES(?,?,?,?,?)'
        ).run(projectId, '本地名 2', 'C:/local2', now - 1000, 10)
        db.prepare('UPDATE projects SET name=?, updated_at=? WHERE id=?').run(
          '本地名 2',
          10,
          projectId
        )
        db.prepare('DELETE FROM sync_conflicts WHERE id=?').run('conflict-e2e-2')
        db.prepare(
          `INSERT INTO sync_conflicts(id,change_id,source_device_id,entity,entity_id,local_payload,
         remote_payload,op,base_version,new_version,lease_epoch,status,reason,created_at,resolved_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
        ).run(
          'conflict-e2e-2',
          'change-e2e-2',
          'device-remote',
          'projects',
          projectId,
          JSON.stringify({ id: projectId, name: '本地名 2', updated_at: 10 }),
          JSON.stringify({ id: projectId, name: '远端名 2', updated_at: 20 }),
          'update',
          10,
          20,
          null,
          'open',
          'version_mismatch',
          now
        )
      },
      { projectId: second.id }
    )

    await openRemote()
    await page.getByTestId('sync-conflict-conflict-e2e-1').waitFor({ timeout: 15000 })
    await page.getByTestId('sync-conflicts-all-remote').click()
    await page.getByRole('button', { name: '全部采用远端' }).last().click()

    await page.getByTestId('sync-conflicts').waitFor({ state: 'detached', timeout: 15000 })
    const remaining = await page.evaluate(() => window.api.sync.conflicts())
    expect(remaining.conflicts).toEqual([])
    // 两条都被覆盖成远端内容
    const names = await page.evaluate(async () => {
      const list = await window.api.projects.list()
      return list.map((item) => item.name)
    })
    expect(names).toContain('远端名')
    expect(names).toContain('远端名 2')
  }, 180000)

  it('界面用的是主进程同一份原因枚举（不是本地副本）', async () => {
    await openRemote()
    const reasons = await page.evaluate(() => window.api.sync.reasons)
    // 关键：枚举来自 preload 暴露的主进程模块
    expect(reasons).toBeTruthy()
    expect(reasons.version_mismatch.label).toContain('两边都改过')
    expect(reasons.stale_revision.resolvable).toBe(false)
    // 画布落后版本只显示"保留本地"，不提供"采用远端"
    expect(reasons.stale_revision.hint).toBeTruthy()
  }, 90000)

  it('画布落后版本冲突在界面上只能保留本地', async () => {
    // 造一条 stale_revision 记录（与真实链路写入的结构一致）
    await ctx.electronApp.evaluate(
      (_electron, { projectId }) => {
        const db = globalThis.__miniagentDB
        const now = Date.now()
        db.prepare('DELETE FROM sync_conflicts WHERE id=?').run('conflict-stale-1')
        db.prepare(
          `INSERT INTO sync_conflicts(id,change_id,source_device_id,entity,entity_id,local_payload,
         remote_payload,op,base_version,new_version,lease_epoch,status,reason,created_at,resolved_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
        ).run(
          'conflict-stale-1',
          'change-stale-1',
          'device-remote',
          'canvas_docs',
          projectId,
          JSON.stringify({
            doc_id: 'doc-1',
            project_id: projectId,
            revision: 9,
            created_at: 1,
            updated_at: 9,
            doc: '{}'
          }),
          JSON.stringify({
            doc_id: 'doc-1',
            project_id: projectId,
            revision: 4,
            created_at: 1,
            updated_at: 4,
            doc: '{}'
          }),
          'insert',
          null,
          4,
          null,
          'open',
          'stale_revision',
          now
        )
      },
      { projectId: project.id }
    )

    await openRemote()
    const card = page.getByTestId('sync-conflict-conflict-stale-1')
    await card.waitFor({ timeout: 15000 })
    expect(await card.textContent()).toContain('落后')
    // 没有"采用远端"按钮
    expect(await page.getByTestId('sync-conflict-remote-conflict-stale-1').count()).toBe(0)
    // 批量"全部采用远端"被禁用
    expect(await page.getByTestId('sync-conflicts-all-remote').isDisabled()).toBe(true)
  }, 120000)
})
