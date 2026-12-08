import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  createAutoUpdateService,
  normalizeProgress,
  normalizeReleaseNotes
} from '../../electron/main/auto-update'

class FakeUpdater extends EventEmitter {
  constructor() {
    super()
    this.checkCalls = 0
    this.downloadCalls = 0
    this.installCalls = []
    this.checkImpl = null
    this.downloadImpl = null
  }

  async checkForUpdates() {
    this.checkCalls += 1
    this.emit('checking-for-update')
    if (this.checkImpl) return this.checkImpl()
    const info = {
      version: '1.3.0',
      releaseName: 'Mini Agent v1.3.0',
      releaseNotes: [{ version: '1.3.0', note: '自动更新' }],
      releaseDate: '2026-12-07T00:00:00.000Z'
    }
    this.emit('update-available', info)
    return { isUpdateAvailable: true, updateInfo: info }
  }

  async downloadUpdate() {
    this.downloadCalls += 1
    if (this.downloadImpl) return this.downloadImpl()
    return null
  }

  quitAndInstall(...args) {
    this.installCalls.push(args)
  }
}

describe('normalizeReleaseNotes / normalizeProgress', () => {
  it('releaseNotes 兼容字符串、数组与空值', () => {
    expect(normalizeReleaseNotes('a\nb')).toBe('a\nb')
    expect(
      normalizeReleaseNotes([
        { version: '1.3.0', note: '第一条' },
        { version: '1.2.0', note: '第二条' },
        null
      ])
    ).toBe('第一条\n\n第二条')
    expect(normalizeReleaseNotes(null)).toBe('')
  })

  it('进度被夹到 0–100 并保留一位小数', () => {
    expect(normalizeProgress({ percent: 42.44, transferred: 10, total: 20 }).percent).toBe(42.4)
    expect(normalizeProgress({ percent: 120 }).percent).toBe(100)
    expect(normalizeProgress({ percent: -3 }).percent).toBe(0)
    expect(normalizeProgress(null)).toEqual({
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0
    })
  })
})

describe('createAutoUpdateService', () => {
  it('check 后由 update-available 进入可下载状态，并广播 release notes', async () => {
    const updater = new FakeUpdater()
    const states = []
    const service = createAutoUpdateService({
      updater,
      currentVersion: '1.2.0',
      onState: (s) => states.push(s),
      progressThrottleMs: 0
    })

    const state = await service.check({ force: true })
    expect(updater.checkCalls).toBe(1)
    expect(state.phase).toBe('available')
    expect(state.version).toBe('1.3.0')
    expect(state.releaseNotes).toBe('自动更新')
    expect(state.currentVersion).toBe('1.2.0')
    expect(states.map((s) => s.phase)).toContain('checking')
    expect(states.map((s) => s.phase)).toContain('available')
  })

  it('TTL 内不重复检查，force 才重新请求；并发检查复用同一个请求', async () => {
    const updater = new FakeUpdater()
    let now = 1000
    let release
    updater.checkImpl = () =>
      new Promise((resolve) => {
        release = () => {
          updater.emit('update-not-available', { version: '1.2.0' })
          resolve({ isUpdateAvailable: false, updateInfo: { version: '1.2.0' } })
        }
      })
    const service = createAutoUpdateService({ updater, currentVersion: '1.2.0', now: () => now })

    const first = service.check({ force: true })
    const second = service.check({ force: true })
    await Promise.resolve()
    expect(updater.checkCalls).toBe(1)
    release()
    await Promise.all([first, second])
    expect((await service.check()).phase).toBe('up-to-date')
    expect(updater.checkCalls).toBe(1)

    now += 60_000
    await service.check()
    expect(updater.checkCalls).toBe(1)

    updater.checkImpl = async () => {
      updater.emit('update-not-available', { version: '1.2.0' })
      return { isUpdateAvailable: false, updateInfo: { version: '1.2.0' } }
    }
    await service.check({ force: true })
    expect(updater.checkCalls).toBe(2)
  })

  it('检查失败进入 error，下一次 force 检查可恢复', async () => {
    const updater = new FakeUpdater()
    let fail = true
    updater.checkImpl = async () => {
      if (fail) throw new Error('network down')
      updater.emit('update-available', { version: '1.3.0' })
      return { isUpdateAvailable: true, updateInfo: { version: '1.3.0' } }
    }
    const service = createAutoUpdateService({ updater, currentVersion: '1.2.0' })

    const bad = await service.check({ force: true })
    expect(bad.phase).toBe('error')
    expect(bad.error).toContain('network down')

    fail = false
    const good = await service.check({ force: true })
    expect(good.phase).toBe('available')
    expect(good.version).toBe('1.3.0')
    expect(good.error).toBeNull()
  })

  it('下载进度与完成事件驱动状态，install 只在 downloaded 时触发', async () => {
    const updater = new FakeUpdater()
    const service = createAutoUpdateService({
      updater,
      currentVersion: '1.2.0',
      progressThrottleMs: 0
    })
    await service.check({ force: true })

    expect(service.install()).toBe(false)
    expect(updater.installCalls).toHaveLength(0)

    await service.download()
    expect(updater.downloadCalls).toBe(1)
    expect(service.getState().phase).toBe('downloading')

    updater.emit('download-progress', {
      percent: 42.5,
      transferred: 50,
      total: 100,
      bytesPerSecond: 1024
    })
    let state = service.getState()
    expect(state.phase).toBe('downloading')
    expect(state.progress.percent).toBe(42.5)

    updater.emit('update-downloaded', { version: '1.3.0' })
    state = service.getState()
    expect(state.phase).toBe('downloaded')
    expect(state.progress.percent).toBe(100)

    expect(service.install()).toBe(true)
    expect(updater.installCalls).toEqual([[true, true]])
  })

  it('下载失败记录错误，可从 error 重试', async () => {
    const updater = new FakeUpdater()
    updater.downloadImpl = async () => {
      throw new Error('download broken')
    }
    const service = createAutoUpdateService({ updater, currentVersion: '1.2.0' })
    await service.check({ force: true })

    await service.download()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const state = service.getState()
    expect(state.phase).toBe('error')
    expect(state.error).toContain('download broken')
  })

  it('禁用时不触网、不启动定时器，状态为 disabled', async () => {
    const updater = new FakeUpdater()
    const service = createAutoUpdateService({
      updater,
      currentVersion: '1.2.0',
      enabled: false
    })
    const state = await service.check({ force: true })
    expect(state.phase).toBe('disabled')
    expect(state.enabled).toBe(false)
    expect(updater.checkCalls).toBe(0)
    service.start()
    expect(service.getState().phase).toBe('disabled')
  })

  it('进度事件按时间节流，100% 始终发布', async () => {
    const updater = new FakeUpdater()
    let now = 1000
    const states = []
    const service = createAutoUpdateService({
      updater,
      currentVersion: '1.2.0',
      now: () => now,
      progressThrottleMs: 250,
      onState: (s) => states.push(s)
    })
    await service.check({ force: true })
    const before = states.length

    updater.emit('download-progress', { percent: 10 })
    updater.emit('download-progress', { percent: 20 })
    expect(states.length).toBe(before + 1)

    now += 300
    updater.emit('download-progress', { percent: 30 })
    expect(states.length).toBe(before + 2)

    updater.emit('download-progress', { percent: 100 })
    expect(states.length).toBe(before + 3)
  })

  it('dispose 移除监听，避免实例重建后重复广播', async () => {
    const updater = new FakeUpdater()
    const service = createAutoUpdateService({ updater, currentVersion: '1.2.0' })
    expect(updater.listenerCount('update-available')).toBe(1)
    service.dispose()
    expect(updater.listenerCount('update-available')).toBe(0)
  })
})
