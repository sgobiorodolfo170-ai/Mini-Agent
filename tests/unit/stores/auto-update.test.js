// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useAutoUpdateStore } from '../../../src/stores/auto-update'

const available = {
  enabled: true,
  autoDownload: false,
  phase: 'available',
  currentVersion: '0.1.2',
  version: '0.1.3',
  releaseName: 'Mini Agent v0.1.3',
  releaseNotes: '自动更新',
  releaseDate: '2026-12-07T00:00:00.000Z',
  progress: null,
  checkedAt: 1_700_000_000_000,
  error: null
}

function stubApi(state = available) {
  const api = {
    autoUpdate: {
      state: vi.fn(async () => state),
      check: vi.fn(async () => state),
      download: vi.fn(async () => state),
      install: vi.fn(async () => true)
    }
  }
  window.api = api
  return api
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('auto-update store', () => {
  it('默认不显示更新入口', () => {
    stubApi()
    const s = useAutoUpdateStore()
    expect(s.shouldShow).toBe(false)
    expect(s.percent).toBe(0)
  })

  it('init 拉取主进程状态并计算入口/进度', async () => {
    stubApi({ ...available, phase: 'downloading', progress: { percent: 42.6 } })
    const s = useAutoUpdateStore()
    await s.init()
    expect(s.enabled).toBe(true)
    expect(s.available).toBe(true)
    expect(s.shouldShow).toBe(true)
    expect(s.percent).toBe(43)
    expect(s.statusText).toBe('下载中 43%')
  })

  it('apply 忽略空载荷，不冲掉已有状态', async () => {
    stubApi()
    const s = useAutoUpdateStore()
    await s.init()
    s.apply(null)
    expect(s.available).toBe(true)
    expect(s.shouldShow).toBe(true)
  })

  it('下载失败但知道目标版本时仍保留入口', async () => {
    stubApi({ ...available, phase: 'error', error: 'download broken' })
    const s = useAutoUpdateStore()
    await s.init()
    expect(s.available).toBe(false)
    expect(s.shouldShow).toBe(true)
    expect(s.statusText).toBe('更新失败')
  })

  it('无版本号时不显示入口', async () => {
    stubApi({ ...available, version: '' })
    const s = useAutoUpdateStore()
    await s.init()
    expect(s.shouldShow).toBe(false)
  })

  it('check 期间 busy 为真，结束后回落', async () => {
    const api = stubApi()
    let release
    api.autoUpdate.check.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(available)
        })
    )
    const s = useAutoUpdateStore()
    const p = s.check(true)
    expect(s.busy).toBe(true)
    release()
    await p
    expect(s.busy).toBe(false)
    expect(api.autoUpdate.check).toHaveBeenCalledWith({ force: true })
  })

  it('download/install 透传主进程并合并状态', async () => {
    const api = stubApi()
    const s = useAutoUpdateStore()
    await s.download()
    expect(api.autoUpdate.download).toHaveBeenCalled()
    expect(s.available).toBe(true)
    await expect(s.install()).resolves.toBe(true)
    expect(api.autoUpdate.install).toHaveBeenCalled()
  })

  it('缺失 autoUpdate 桥（旧版 preload）时静默跳过', async () => {
    window.api = {}
    const s = useAutoUpdateStore()
    await expect(s.init()).resolves.toBeUndefined()
    await expect(s.check()).resolves.toBeUndefined()
    await expect(s.download()).resolves.toBeUndefined()
    await expect(s.install()).resolves.toBe(false)
    expect(s.shouldShow).toBe(false)
  })
})
