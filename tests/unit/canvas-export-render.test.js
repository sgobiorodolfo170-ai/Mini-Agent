// 草图/画布位图导出的离屏渲染器：复用窗口 + 串行队列（待办 #4）。
// 这里不开真窗口，用假 BrowserWindow 验证「同一时刻只有一个渲染占用窗口」；
// 真实像素与分块拼接由 e2e / 人工导出兜底。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')

const EXPORT_PATH = '../../electron/main/canvas/export'
let originalElectron
let exporter
let instances
let events
let failNextLoad

function tick(ms = 5) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class FakeWindow {
  constructor(options) {
    this.options = options
    this.destroyed = false
    this.loading = false
    this.closedHandlers = []
    this.contentSize = [options.width, options.height]
    this.setContentSizeCalls = []
    this.webContents = {
      capturePage: async () => {
        events.push('capture')
        await tick()
        return { isEmpty: () => false, toPNG: () => Buffer.from('png') }
      },
      executeJavaScript: async () => {
        events.push('scroll')
      },
      printToPDF: async () => Buffer.from('pdf')
    }
    instances.push(this)
  }

  async loadURL() {
    if (this.loading) throw new Error('并发渲染：上一个页面还没加载完')
    this.loading = true
    events.push('load:start')
    await tick(10)
    if (failNextLoad) {
      failNextLoad = false
      this.loading = false
      throw new Error('load failed')
    }
    events.push('load:end')
    this.loading = false
  }

  getContentSize() {
    return this.contentSize
  }

  setContentSize(width, height) {
    this.contentSize = [width, height]
    this.setContentSizeCalls.push([width, height])
  }

  isDestroyed() {
    return this.destroyed
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    events.push('destroy')
    for (const handler of this.closedHandlers) handler()
  }

  once(event, handler) {
    if (event === 'closed') this.closedHandlers.push(handler)
  }
}

beforeEach(() => {
  originalElectron = require.cache[electronPath].exports
  require.cache[electronPath].exports = {
    app: { on: () => {} },
    nativeImage: { createFromBitmap: () => ({ toPNG: () => Buffer.alloc(1) }) },
    BrowserWindow: FakeWindow
  }
  delete require.cache[require.resolve(EXPORT_PATH)]
  exporter = require(EXPORT_PATH)
  instances = []
  events = []
  failNextLoad = false
})

afterEach(() => {
  exporter.dispose()
  delete require.cache[require.resolve(EXPORT_PATH)]
  require.cache[electronPath].exports = originalElectron
})

describe('离屏渲染器：窗口复用与串行化', () => {
  it('并发导出排队复用同一个窗口，不会同时加载两个页面', async () => {
    const [a, b] = await Promise.all([
      exporter.render({ html: '<p>a</p>', width: 100, height: 100 }),
      exporter.render({ html: '<p>b</p>', width: 120, height: 110 })
    ])
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    expect(instances).toHaveLength(1)
    // 第二次只改尺寸，不新建窗口
    expect(instances[0].setContentSizeCalls).toEqual([[120, 110]])
    // 两个任务各自完整走完 load → capture，没有交叉
    expect(events.filter((e) => e === 'load:start')).toHaveLength(2)
    expect(events.indexOf('capture')).toBeGreaterThan(events.indexOf('load:end'))
    expect(events.lastIndexOf('load:start')).toBeGreaterThan(events.indexOf('capture'))
  })

  it('窗口被销毁后自动重建', async () => {
    await exporter.render({ html: '<p>1</p>', width: 100, height: 100 })
    instances[0].destroy()
    await exporter.render({ html: '<p>2</p>', width: 100, height: 100 })
    expect(instances).toHaveLength(2)
    expect(instances[1].options.show).toBe(false)
    expect(instances[1].options.webPreferences.offscreen).toBe(true)
  })

  it('渲染失败会丢弃窗口，下一次重新创建而不是复用坏状态', async () => {
    failNextLoad = true
    await expect(exporter.render({ html: '<p>bad</p>', width: 100, height: 100 })).rejects.toThrow(
      /load failed/
    )
    expect(instances[0].isDestroyed()).toBe(true)
    const ok = await exporter.render({ html: '<p>ok</p>', width: 100, height: 100 })
    expect(ok.ok).toBe(true)
    expect(instances).toHaveLength(2)
  })

  it('PDF 走 printToPDF，同样复用窗口', async () => {
    const first = await exporter.render({
      html: '<p>pdf</p>',
      width: 100,
      height: 100,
      format: 'pdf'
    })
    const second = await exporter.render({ html: '<p>png</p>', width: 100, height: 100 })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(instances).toHaveLength(1)
  })

  it('dispose 释放窗口后再次导出会重建', async () => {
    await exporter.render({ html: '<p>1</p>', width: 100, height: 100 })
    exporter.dispose()
    expect(instances[0].isDestroyed()).toBe(true)
    await exporter.render({ html: '<p>2</p>', width: 100, height: 100 })
    expect(instances).toHaveLength(2)
  })
})
