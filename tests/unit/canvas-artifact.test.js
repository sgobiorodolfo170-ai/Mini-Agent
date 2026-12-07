import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const sanitize = require('../../electron/main/artifacts/sanitize')
const artifacts = require('../../electron/main/artifacts')

const PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><title>草图</title></head><body><h1>你好</h1></body></html>'

let root

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-artifacts-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function service() {
  return artifacts.createArtifactService({ root })
}

describe('HTML 净化：允许的静态内容', () => {
  it('普通 HTML、内联样式与 data: 图片都放行', () => {
    const html = `${PAGE.replace('</body>', '<img src="data:image/png;base64,iVBORw0KGgo=" alt=""><style>h1{color:#333}</style></body>')}`
    const result = sanitize.inspect(html)
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
  })

  it('允许相对路径引用本地资源', () => {
    const html = PAGE.replace('</body>', '<img src="assets/a.png" alt=""></body>')
    expect(sanitize.inspect(html).ok).toBe(true)
  })
})

describe('HTML 净化：拒绝的构造', () => {
  const cases = [
    ['<script>alert(1)</script>', 'script-tag'],
    ['<div onclick="x()">a</div>', 'inline-event'],
    ['<a href="javascript:alert(1)">x</a>', 'javascript-url'],
    ['<img src="https://example.com/a.png">', 'external-resource'],
    ['<link href="//cdn.example.com/a.css" rel="stylesheet">', 'external-resource'],
    ['<img src="file:///C:/Windows/win.ini">', 'file-url'],
    ['<div style="width:expression(alert(1))">x</div>', 'css-expression'],
    ['<style>a{background:url(javascript:alert(1))}</style>', 'css-javascript-url'],
    ['<meta http-equiv="refresh" content="0;url=https://x">', 'meta-refresh'],
    ['<style>a{background:url(https://x/a.png)}</style>', 'external-css-url']
  ]

  for (const [snippet, rule] of cases) {
    it(`拒绝 ${rule}`, () => {
      const result = sanitize.inspect(PAGE.replace('</body>', `${snippet}</body>`))
      expect(result.ok).toBe(false)
      expect(result.issues.map((issue) => issue.rule)).toContain(rule)
    })
  }

  it('空内容与超限内容被拒', () => {
    expect(sanitize.inspect('   ').issues[0].rule).toBe('empty')
    const huge = `${PAGE}${'<!--x-->'.repeat(400000)}`
    expect(sanitize.inspect(huge).issues[0].rule).toBe('too-large')
  })

  it('错误描述指出行号，而不是笼统一句', () => {
    const html = PAGE.replace('</body>', '\n\n<script>x()</script></body>')
    const result = sanitize.inspect(html)
    // 行号必须指向真实那一行：按实际位置算，不写死
    const issue = result.issues.find((item) => item.rule === 'script-tag')
    expect(issue.line).toBe(html.slice(0, html.indexOf('<script')).split('\n').length)
    expect(sanitize.describe(result.issues)).toContain(`第 ${issue.line} 行`)
    expect(sanitize.describe(result.issues)).toContain('script')
  })

  it('问题数有上限，不会把整份文件刷进错误信息', () => {
    const html = `${PAGE}${'<script>x</script>'.repeat(50)}`
    expect(sanitize.inspect(html).issues.length).toBeLessThanOrEqual(8)
  })
})

describe('Artifact 服务：增删改查', () => {
  it('创建后能读回原文，清单落盘', () => {
    const svc = service()
    const created = svc.create({ title: '首页草图', html: PAGE, width: 1440, height: 900 })
    expect(created.ok).toBe(true)
    expect(created.artifact.dimensions).toEqual({ width: 1440, height: 900 })

    const read = svc.read(created.artifact.id)
    expect(read.ok).toBe(true)
    expect(read.artifact.html).toBe(PAGE)
    expect(fs.existsSync(path.join(root, created.artifact.id, 'manifest.json'))).toBe(true)
    expect(fs.existsSync(path.join(root, created.artifact.id, 'pages', 'index.html'))).toBe(true)
  })

  it('拒绝空标题与危险内容', () => {
    const svc = service()
    expect(svc.create({ title: '  ', html: PAGE })).toMatchObject({ ok: false })
    const bad = svc.create({
      title: 'x',
      html: PAGE.replace('</body>', '<script>1</script></body>')
    })
    expect(bad.ok).toBe(false)
    expect(bad.reason).toContain('script')
  })

  it('尺寸被限制在 120–4000', () => {
    const svc = service()
    const tiny = svc.create({ title: 'a', html: PAGE, width: 1, height: 1 })
    expect(tiny.artifact.dimensions).toEqual({ width: 120, height: 120 })
    const big = svc.create({ title: 'b', html: PAGE, width: 99999, height: 99999 })
    expect(big.artifact.dimensions).toEqual({ width: 4000, height: 4000 })
  })

  it('列表按更新时间倒序', () => {
    const svc = service()
    const first = svc.create({ title: '第一个', html: PAGE })
    const second = svc.create({ title: '第二个', html: PAGE })
    svc.set(first.artifact.id, { html: PAGE.replace('你好', '改过') })
    const listed = svc.list()
    expect(listed.artifacts.map((item) => item.title)).toEqual(['第一个', '第二个'])
    expect(listed.artifacts[0].id).toBe(first.artifact.id)
    expect(second.ok).toBe(true)
  })

  it('set 带过期版本返回 stale，且不覆盖磁盘内容', () => {
    const svc = service()
    const created = svc.create({ title: 'x', html: PAGE })
    const firstUpdatedAt = created.artifact.updatedAt
    const ok = svc.set(created.artifact.id, {
      html: PAGE.replace('你好', '第一版'),
      expectedUpdatedAt: firstUpdatedAt
    })
    expect(ok.ok).toBe(true)
    const stale = svc.set(created.artifact.id, {
      html: PAGE.replace('你好', '第二版'),
      expectedUpdatedAt: firstUpdatedAt
    })
    expect(stale).toMatchObject({ ok: false, stale: true })
    expect(svc.read(created.artifact.id).artifact.html).toContain('第一版')
  })

  it('set 不传版本时强制覆盖，供"就按我说的改"用', () => {
    const svc = service()
    const created = svc.create({ title: 'x', html: PAGE })
    svc.set(created.artifact.id, { html: PAGE.replace('你好', '强制') })
    expect(svc.read(created.artifact.id).artifact.html).toContain('强制')
  })

  it('set 同样拒绝危险内容', () => {
    const svc = service()
    const created = svc.create({ title: 'x', html: PAGE })
    const bad = svc.set(created.artifact.id, {
      html: PAGE.replace('</body>', '<img src="https://evil.test/x.png"></body>')
    })
    expect(bad.ok).toBe(false)
    expect(svc.read(created.artifact.id).artifact.html).toBe(PAGE)
  })

  it('改名同步到页面名，且标题不能为空', () => {
    const svc = service()
    const created = svc.create({ title: '旧名', html: PAGE })
    const renamed = svc.set(created.artifact.id, { html: PAGE, title: '新名' })
    expect(renamed.artifact.title).toBe('新名')
    expect(renamed.artifact.pages[0].name).toBe('新名')
    expect(svc.set(created.artifact.id, { html: PAGE, title: '   ' })).toMatchObject({ ok: false })
  })

  it('删除后读不到，且不影响其它草图', () => {
    const svc = service()
    const keep = svc.create({ title: '留着', html: PAGE })
    const drop = svc.create({ title: '删掉', html: PAGE })
    expect(svc.remove(drop.artifact.id).ok).toBe(true)
    expect(svc.read(drop.artifact.id)).toMatchObject({ ok: false })
    expect(svc.read(keep.artifact.id).ok).toBe(true)
    expect(svc.list().artifacts).toHaveLength(1)
  })

  it('非法 id 一律拒绝，不触碰文件系统', () => {
    const svc = service()
    expect(svc.read('../../etc/passwd')).toMatchObject({ ok: false })
    expect(svc.read('not-a-uuid')).toMatchObject({ ok: false })
    expect(() => artifacts.dirFor(root, '../escape')).toThrow()
  })

  it('render 只返回净化通过的页面与尺寸', () => {
    const svc = service()
    const created = svc.create({ title: '渲染', html: PAGE, width: 800, height: 600 })
    const rendered = svc.render(created.artifact.id)
    expect(rendered.ok).toBe(true)
    expect(rendered.payload).toMatchObject({ width: 800, height: 600 })
    expect(rendered.payload.html).toBe(PAGE)
  })

  it('磁盘上的文件被手工篡改成危险内容时，render 也会拒绝', () => {
    const svc = service()
    const created = svc.create({ title: 'x', html: PAGE })
    fs.writeFileSync(
      path.join(root, created.artifact.id, 'pages', 'index.html'),
      PAGE.replace('</body>', '<script>evil()</script></body>')
    )
    expect(svc.render(created.artifact.id)).toMatchObject({ ok: false })
  })
})

describe('画布草图节点', () => {
  it('节点只存 artifactId 与 pagePath，缺少任一被拒', () => {
    const canvas = require('../../electron/main/canvas')
    const doc = canvas.emptyDoc('d1')
    const node = canvas.createArtifactNode(doc, { artifactId: 'a-1', name: '草图' })
    expect(node.kind).toBe('artifact')
    expect(node.content).toEqual({ artifactId: 'a-1', pagePath: 'pages/index.html' })

    expect(canvas.applyOp(doc, { type: 'create', node: { ...node, content: {} } })).toMatchObject({
      ok: false
    })
    expect(
      canvas.applyOp(doc, { type: 'create', node: { ...node, content: { artifactId: 'a' } } })
    ).toMatchObject({ ok: false })
  })
})
