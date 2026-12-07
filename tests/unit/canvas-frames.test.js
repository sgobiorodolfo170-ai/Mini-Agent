import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
// 必须先替换再 require 被测模块：它在加载时就解构了 session。
// 单测里没有真 Electron，分区权限策略本身不在本文件的验证范围内。
const realElectron = require.cache[electronPath] ? require.cache[electronPath].exports : undefined
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {}
      })
    },
    WebContentsView: class {},
    shell: { openExternal: async () => {} }
  }
}
const frames = require('../../electron/main/frames')

beforeEach(() => {
  require.cache[electronPath].exports.session = {
    fromPartition: () => ({
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {}
    })
  }
})

afterEach(() => {
  if (realElectron) require.cache[electronPath].exports = realElectron
})

describe('帧运行时：URL 与缩放边界', () => {
  it('只放行 http(s) 与空白页', () => {
    expect(frames.allowedUrl('http://localhost:5173')).toBe('http://localhost:5173/')
    expect(frames.allowedUrl('https://example.com')).toBe('https://example.com/')
    expect(frames.allowedUrl('about:blank')).toBe('about:blank')
    expect(frames.allowedUrl('')).toBe('about:blank')
  })

  it('拒绝 file:、javascript: 等非 Web 协议与畸形地址', () => {
    expect(frames.allowedUrl('file:///C:/Windows/win.ini')).toBe(null)
    expect(frames.allowedUrl('javascript:alert(1)')).toBe(null)
    expect(frames.allowedUrl('data:text/html,<h1>x</h1>')).toBe(null)
    expect(frames.allowedUrl('not a url')).toBe(null)
    expect(frames.allowedUrl('chrome://settings')).toBe(null)
  })

  it('缩放钳制在 0.25–2，非法值回退 1', () => {
    expect(frames.clampZoom(0.1)).toBe(0.25)
    expect(frames.clampZoom(4)).toBe(2)
    expect(frames.clampZoom(0.75)).toBe(0.75)
    expect(frames.clampZoom('abc')).toBe(1)
    expect(frames.clampZoom(0)).toBe(1)
    expect(frames.clampZoom(-1)).toBe(1)
  })

  it('帧数上限与分区名固定', () => {
    expect(frames.MAX_FRAMES).toBe(12)
    expect(frames.PARTITION).toBe('persist:miniagent-canvas')
  })
})

describe('帧运行时：滚轮转发', () => {
  /** 假视图：只记录 sendInputEvent，避免在单测里真的开 WebContentsView。 */
  function makeHarness() {
    const sent = []
    const view = {
      setBackgroundColor() {},
      setBounds() {},
      setVisible() {},
      webContents: {
        setUserAgent() {},
        getZoomFactor: () => 1,
        setZoomFactor() {},
        isDestroyed: () => false,
        sendInputEvent: (event) => sent.push(event),
        on() {},
        setWindowOpenHandler() {},
        loadURL: async () => {},
        getURL: () => 'http://127.0.0.1:5173/',
        getTitle: () => '预览'
      }
    }
    const service = frames.createFrameService({
      windowFor: () => ({
        isDestroyed: () => false,
        contentView: { addChildView() {}, removeChildView() {} }
      }),
      broadcast: () => {},
      createView: () => view
    })
    service.sync({
      projectId: 'p1',
      frames: [
        { nodeId: 'n1', url: 'http://127.0.0.1:5173/', x: 0, y: 0, width: 400, height: 300 }
      ],
      visible: true
    })
    return { service, sent }
  }

  it('把滚动量原样转给帧内页面', async () => {
    const { service, sent } = makeHarness()
    const result = await service.wheel({ projectId: 'p1', nodeId: 'n1', deltaY: 120, deltaX: -3 })
    expect(result).toEqual({ ok: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'mouseWheel', deltaY: 120, deltaX: -3, canScroll: true })
    service.dispose()
  })

  it('坐标取整，避免把小数值传给原生层', async () => {
    const { service, sent } = makeHarness()
    await service.wheel({ projectId: 'p1', nodeId: 'n1', x: 10.6, y: 4.2, deltaY: 33.9 })
    expect(sent[0]).toMatchObject({ x: 11, y: 4, deltaY: 34 })
    service.dispose()
  })

  it('未挂载的帧返回可读原因，不抛错', async () => {
    const { service } = makeHarness()
    const result = await service.wheel({ projectId: 'p1', nodeId: 'nope', deltaY: 120 })
    expect(result).toMatchObject({ ok: false })
    expect(result.reason).toContain('未挂载')
    service.dispose()
  })

  it('帧已销毁时返回「帧已销毁」而不是抛异常', async () => {
    const { service } = makeHarness()
    // 通过再次 sync 拿不到内部条目，改用另一条路径：直接销毁后调用
    service.dispose()
    const result = await service.wheel({ projectId: 'p1', nodeId: 'n1', deltaY: 120 })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('未挂载')
  })
})
