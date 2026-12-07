import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const canvasCore = require('../../electron/main/canvas')
const { createCanvasTools } = require('../../electron/main/agent/canvas-tools')

function makeCtx({ withProject = true } = {}) {
  let doc = canvasCore.emptyDoc('doc-1')
  doc.projectId = 'p1'
  const previews = { state: 'stopped', url: null }
  const ctx = {
    canvas: withProject
      ? {
          projectId: 'p1',
          projectPath: 'C:\\proj',
          snapshot: () => ({ doc, view: {}, canUndo: false, canRedo: false }),
          apply: (id, ops) => {
            const result = canvasCore.applyOps(doc, Array.isArray(ops) ? ops : [ops])
            if (result.ok) {
              doc = { ...result.doc, projectId: 'p1' }
              return { ok: true, doc, canUndo: true, canRedo: false }
            }
            return result
          },
          undo: () => ({ ok: false, reason: '没有可撤销的操作', doc }),
          redo: () => ({ ok: false, reason: '没有可重做的操作', doc }),
          firstRestingPageId: canvasCore.firstRestingPageId,
          createFrameNode: canvasCore.createFrameNode,
          createTextNode: canvasCore.createTextNode,
          createPage: canvasCore.createPage,
          duplicateOps: canvasCore.duplicateOps,
          uid: canvasCore.uid
        }
      : null,
    preview: {
      state: () => ({ ...previews, logs: [] }),
      start: vi.fn(async () => ({
        ok: true,
        state: 'running',
        url: 'http://127.0.0.1:5555/',
        port: 5555
      })),
      stop: vi.fn(async () => ({ ok: true, state: 'stopped' }))
    }
  }
  return { ctx, previews, getDoc: () => doc }
}

function byName(tools, name) {
  return tools.find((tool) => tool.name === name)
}

describe('画布工具：注册范围与风险级', () => {
  it('没有项目的会话不注册任何画布工具', () => {
    const { ctx } = makeCtx({ withProject: false })
    expect(createCanvasTools(ctx)).toEqual([])
  })

  it('读工具为 readonly，删除与撤销为 side_effect，其余为 routine', () => {
    const { ctx } = makeCtx()
    const tools = createCanvasTools(ctx)
    const risk = Object.fromEntries(tools.map((tool) => [tool.name, tool.risk]))
    expect(risk.canvas_list).toBe('readonly')
    expect(risk.preview_state).toBe('readonly')
    expect(risk.canvas_capture).toBe('readonly')
    expect(risk.canvas_remove).toBe('side_effect')
    expect(risk.canvas_undo).toBe('side_effect')
    expect(risk.canvas_redo).toBe('side_effect')
    expect(risk.preview_start).toBe('side_effect')
    expect(risk.canvas_add_frame).toBe('routine')
    expect(risk.canvas_move).toBe('routine')
  })

  it('每个工具都有 JSON Schema 参数与描述', () => {
    const { ctx } = makeCtx()
    for (const tool of createCanvasTools(ctx)) {
      expect(tool.description.length).toBeGreaterThan(10)
      expect(tool.parameters).toMatchObject({ type: 'object' })
      expect(typeof tool.handler).toBe('function')
    }
  })
})

describe('画布工具：读写行为', () => {
  let env

  beforeEach(() => {
    env = makeCtx()
    env.previews.state = 'running'
    env.previews.url = 'http://127.0.0.1:5555/'
  })

  it('canvas_list 返回页面与对象', async () => {
    const tools = createCanvasTools(env.ctx)
    const raw = await byName(tools, 'canvas_list').handler({})
    const parsed = JSON.parse(raw)
    expect(parsed.pages).toHaveLength(1)
    expect(parsed.nodes).toEqual([])
  })

  it('没有 url 时用运行中的预览地址建帧', async () => {
    const tools = createCanvasTools(env.ctx)
    const message = await byName(tools, 'canvas_add_frame').handler({ name: '首页' })
    expect(message).toContain('5555')
    const doc = env.getDoc()
    const node = Object.values(doc.nodes)[0]
    expect(node.kind).toBe('browser')
    expect(node.content.homeUrl).toBe('http://127.0.0.1:5555/')
    expect(node.name).toBe('首页')
  })

  it('预览未运行且未给 url 时拒绝建帧', async () => {
    env.previews.state = 'stopped'
    env.previews.url = null
    const tools = createCanvasTools(env.ctx)
    await expect(byName(tools, 'canvas_add_frame').handler({})).rejects.toThrow(/预览未就绪/)
  })

  it('beside 把新帧放到指定对象右侧', async () => {
    const tools = createCanvasTools(env.ctx)
    await byName(tools, 'canvas_add_frame').handler({ url: 'http://localhost:3000' })
    const first = Object.values(env.getDoc().nodes)[0]
    await byName(tools, 'canvas_add_frame').handler({
      url: 'http://localhost:3000/about',
      beside: first.id
    })
    const second = Object.values(env.getDoc().nodes).find((node) => node.id !== first.id)
    expect(second.x).toBe(first.x + first.width + 80)
    expect(second.y).toBe(first.y)
  })

  it('canvas_move 批量移动并拒绝不存在的对象', async () => {
    const tools = createCanvasTools(env.ctx)
    await byName(tools, 'canvas_add_frame').handler({ url: 'http://localhost:3000' })
    const node = Object.values(env.getDoc().nodes)[0]
    await byName(tools, 'canvas_move').handler({ items: [{ id: node.id, x: 400, y: 300 }] })
    expect(env.getDoc().nodes[node.id]).toMatchObject({ x: 400, y: 300 })
    await expect(
      byName(tools, 'canvas_move').handler({ items: [{ id: 'ghost', x: 1, y: 1 }] })
    ).rejects.toThrow(/节点不存在/)
  })

  it('canvas_remove 移除对象，描述里说明可撤销', async () => {
    const tools = createCanvasTools(env.ctx)
    await byName(tools, 'canvas_add_text').handler({ text: '标题' })
    const node = Object.values(env.getDoc().nodes)[0]
    const message = await byName(tools, 'canvas_remove').handler({ ids: [node.id] })
    expect(message).toContain('canvas_undo')
    expect(Object.keys(env.getDoc().nodes)).toHaveLength(0)
  })

  it('canvas_set_url 拒绝非 http 协议', async () => {
    const tools = createCanvasTools(env.ctx)
    await byName(tools, 'canvas_add_frame').handler({ url: 'http://localhost:3000' })
    const node = Object.values(env.getDoc().nodes)[0]
    await expect(
      byName(tools, 'canvas_set_url').handler({ id: node.id, url: 'file:///etc/passwd' })
    ).rejects.toThrow(/http/)
  })

  it('canvas_duplicate 生成新 id 并偏移 40px', async () => {
    const tools = createCanvasTools(env.ctx)
    await byName(tools, 'canvas_add_frame').handler({ url: 'http://localhost:3000' })
    const node = Object.values(env.getDoc().nodes)[0]
    await byName(tools, 'canvas_duplicate').handler({ ids: [node.id] })
    const nodes = Object.values(env.getDoc().nodes)
    expect(nodes).toHaveLength(2)
    const copy = nodes.find((item) => item.id !== node.id)
    expect(copy.x).toBe(node.x + 40)
  })

  it('canvas_page 的 create/list/rename/remove 走通', async () => {
    const tools = createCanvasTools(env.ctx)
    const pageTool = byName(tools, 'canvas_page')
    const created = await pageTool.handler({ action: 'create', name: '方案 B' })
    expect(created).toContain('方案 B')
    const list = JSON.parse(await pageTool.handler({ action: 'list' }))
    expect(list).toHaveLength(2)
    const target = list.find((page) => page.name === '方案 B')
    await pageTool.handler({ action: 'rename', pageId: target.id, name: '方案 C' })
    const renamed = JSON.parse(await pageTool.handler({ action: 'list' }))
    expect(renamed.some((page) => page.name === '方案 C')).toBe(true)
    await pageTool.handler({ action: 'remove', pageId: target.id })
    const after = JSON.parse(await pageTool.handler({ action: 'list' }))
    expect(after).toHaveLength(1)
  })

  it('canvas_page 拒绝未知 action', async () => {
    const tools = createCanvasTools(env.ctx)
    await expect(byName(tools, 'canvas_page').handler({ action: 'explode' })).rejects.toThrow(
      /action/
    )
  })

  it('canvas_add_text 拒绝空文本', async () => {
    const tools = createCanvasTools(env.ctx)
    await expect(byName(tools, 'canvas_add_text').handler({ text: '   ' })).rejects.toThrow(
      /不能为空/
    )
  })
})

describe('画布工具：草图', () => {
  function withArtifacts() {
    const env = makeCtx()
    const store = new Map()
    env.ctx.canvas.createArtifactNode = canvasCore.createArtifactNode
    env.ctx.artifacts = {
      list: () => ({ ok: true, artifacts: [...store.values()] }),
      read: (id) =>
        store.has(id) ? { ok: true, artifact: store.get(id) } : { ok: false, reason: '草图不存在' },
      create: ({ title, width = 1280, height = 900 }) => {
        const id = `artifact-${store.size + 1}`
        const artifact = {
          id,
          title,
          dimensions: { width, height },
          updatedAt: '2026-12-06T00:00:00.000Z',
          html: '<h1>x</h1>'
        }
        store.set(id, artifact)
        return { ok: true, artifact }
      },
      set: () => ({ ok: false, reason: '未实现' })
    }
    return env
  }

  it('artifact_place 是 routine，把已有草图放到当前页并偏移出新节点', async () => {
    const env = withArtifacts()
    const tools = createCanvasTools(env.ctx)
    const place = byName(tools, 'artifact_place')
    expect(place.risk).toBe('routine')

    const created = await byName(tools, 'artifact_create').handler({
      title: '草图 A',
      html: '<p>x</p>',
      place: false
    })
    expect(created).toContain('artifact_place')

    const message = await place.handler({ id: 'artifact-1' })
    expect(message).toContain('草图 A')
    const nodes = Object.values(env.getDoc().nodes)
    expect(nodes).toHaveLength(1)
    expect(nodes[0].kind).toBe('artifact')
    expect(nodes[0].content.artifactId).toBe('artifact-1')
  })

  it('artifact_place 拒绝不存在的草图，且不写节点', async () => {
    const env = withArtifacts()
    const tools = createCanvasTools(env.ctx)
    await expect(byName(tools, 'artifact_place').handler({ id: 'nope' })).rejects.toThrow(/不存在/)
    expect(Object.keys(env.getDoc().nodes)).toHaveLength(0)
  })

  it('artifact_place 支持指定页面与位置', async () => {
    const env = withArtifacts()
    const tools = createCanvasTools(env.ctx)
    await byName(tools, 'artifact_create').handler({ title: 'B', html: '<p>x</p>', place: false })
    const page = canvasCore.createPage(env.getDoc(), '第二页')
    const doc = env.getDoc()
    doc.pages[page.id] = page
    const message = await byName(tools, 'artifact_place').handler({
      id: 'artifact-1',
      pageId: page.id,
      x: 120,
      y: 240
    })
    expect(message).toContain('第二页')
    const node = Object.values(env.getDoc().nodes)[0]
    expect(node.pageId).toBe(page.id)
    expect(node.x).toBe(120)
    expect(node.y).toBe(240)
  })
})

describe('画布工具：预览', () => {
  it('preview_start 没关联项目目录时报错', async () => {
    const { ctx } = makeCtx()
    ctx.canvas.projectPath = null
    const tools = createCanvasTools(ctx)
    await expect(byName(tools, 'preview_start').handler({})).rejects.toThrow(/项目目录/)
  })

  it('preview_start 成功时返回地址与端口', async () => {
    const { ctx } = makeCtx()
    const tools = createCanvasTools(ctx)
    const message = await byName(tools, 'preview_start').handler({})
    expect(message).toContain('127.0.0.1:5555')
    expect(ctx.preview.start).toHaveBeenCalledWith('p1', { dir: 'C:\\proj', script: undefined })
  })

  it('preview_state 返回状态与日志', async () => {
    const { ctx } = makeCtx()
    const tools = createCanvasTools(ctx)
    const parsed = JSON.parse(await byName(tools, 'preview_state').handler({}))
    expect(parsed).toHaveProperty('state')
    expect(parsed).toHaveProperty('logs')
  })
})

describe('画布工具：截图与视觉能力', () => {
  function withFrames(supportsVision) {
    const { ctx } = makeCtx()
    ctx.supportsVision = supportsVision
    ctx.frames = {
      capture: async () => ({
        ok: true,
        dataUrl: 'data:image/png;base64,AAAA',
        width: 320,
        height: 200
      })
    }
    return createCanvasTools(ctx)
  }

  it('未标记视觉时只返回文本，不把 base64 交给模型', async () => {
    const tools = withFrames(false)
    const result = await byName(tools, 'canvas_capture').handler({ nodeId: 'n1' })
    expect(typeof result).toBe('string')
    expect(result).toContain('未标记支持视觉')
    expect(result).not.toContain('base64')
  })

  it('标记视觉时返回 text + image_url 多模态结果', async () => {
    const tools = withFrames(true)
    const result = await byName(tools, 'canvas_capture').handler({ nodeId: 'n1' })
    expect(result.content[0].type).toBe('text')
    expect(result.content[1]).toMatchObject({ type: 'image_url' })
  })
})
