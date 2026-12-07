import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const sanitize = require('../../electron/main/artifacts/sanitize')
const privacy = require('../../electron/main/artifacts/privacy')
const bundle = require('../../electron/main/artifacts/bundle')
const exporter = require('../../electron/main/artifacts/export')
const artifacts = require('../../electron/main/artifacts')

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)

const PAGE =
  '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>你好</h1></body></html>'

let root

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-artifact-export-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function withBody(snippet) {
  return PAGE.replace('</body>', `${snippet}</body>`)
}

describe('净化加固：属性不加引号 / 实体编码 / 嵌入对象', () => {
  const cases = [
    ['<img src=https://evil.test/a.png>', 'external-resource'],
    ['<a href=//evil.test/x>go</a>', 'external-resource'],
    ['<img src=file:///C:/Windows/win.ini>', 'file-url'],
    ['<img srcset="https://evil.test/a.png 1x">', 'external-resource'],
    ['<style>@import "https://evil.test/a.css";</style>', 'external-css-url'],
    ['<style>@import url(//evil.test/a.css);</style>', 'external-css-url'],
    ['<form action="https://evil.test"><input></form>', 'external-resource'],
    ['<button formaction=https://evil.test>x</button>', 'external-resource'],
    ['<a href="jav&#x61;script:alert(1)">x</a>', 'javascript-url'],
    ['<a href="java&#115;cript:alert(1)">x</a>', 'javascript-url'],
    ['<a href=" vbscript:msgbox(1)">x</a>', 'javascript-url'],
    ['<iframe srcdoc="<b>x</b>"></iframe>', 'embedded-object'],
    ['<iframe src="data:text/html;base64,PHNjcmlwdD4="></iframe>', 'active-data-url'],
    ['<object data="//evil.test/x"></object>', 'embedded-object'],
    ['<embed src="//evil.test/x">', 'embedded-object'],
    ['<applet code="x"></applet>', 'embedded-object'],
    ['<base href="https://evil.test/">', 'base-tag']
  ]

  for (const [snippet, rule] of cases) {
    it(`拒绝 ${rule}：${snippet.slice(0, 34)}`, () => {
      const result = sanitize.inspect(withBody(snippet))
      expect(result.ok).toBe(false)
      expect(result.issues.map((issue) => issue.rule)).toContain(rule)
    })
  }

  it('data:image / data:font 与相对路径仍然放行', () => {
    const ok = sanitize.inspect(
      withBody(
        '<img src="data:image/png;base64,iVBORw0KGgo="><img src="assets/a.png">' +
          '<style>@font-face{src:url(data:font/woff2;base64,AAAA)}</style>' +
          '<a href="#top">top</a><a href="pages/a.html">a</a>'
      )
    )
    expect(ok.ok).toBe(true)
  })

  it('注释里的危险文本不误报，真实标签才报', () => {
    const result = sanitize.inspect(
      withBody('<!-- <script>x</script> --><p>正常</p><img src="assets/a.png">')
    )
    expect(result.ok).toBe(true)
  })

  it('标签里的 > 出现在属性值中不会把标签截断', () => {
    const result = sanitize.inspect(withBody('<p title="1 > 0">x</p><script>y</script>'))
    expect(result.ok).toBe(false)
    expect(result.issues[0].rule).toBe('script-tag')
  })

  it('可调体积上限：导出成品可以超过 2MB', () => {
    const big = `<div>${'x'.repeat(2 * 1024 * 1024 + 10)}</div>`
    expect(sanitize.inspect(big).ok).toBe(false)
    expect(sanitize.inspect(big, { maxBytes: 8 * 1024 * 1024 }).ok).toBe(true)
  })
})

describe('隐私扫描', () => {
  it('识别本机路径、本机服务与内网地址', () => {
    const text = [
      '<p>D:\\work\\mini\\a.html</p>',
      '<p>/home/alice/app/index.js</p>',
      '<a href="http://localhost:5173/preview">x</a>',
      '<p>192.168.1.20:8080</p>',
      '<p>file:///C:/secret.txt</p>'
    ].join('\n')
    const rules = privacy.scan(text).issues.map((issue) => issue.rule)
    expect(rules).toContain('machine-path')
    expect(rules).toContain('unix-home-path')
    expect(rules).toContain('localhost')
    expect(rules).toContain('private-ip')
    expect(rules).toContain('file-url')
  })

  it('识别常见密钥格式', () => {
    const text = [
      'const a = "sk-abcdefghijklmnopqrstuvwxyz012345"',
      'const b = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"',
      'const c = "AKIAIOSFODNN7EXAMPLE"',
      'Authorization: Bearer abcdefghijklmnopqrstuvwx',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
      '-----BEGIN RSA PRIVATE KEY-----'
    ].join('\n')
    const rules = privacy.scan(text).issues.map((issue) => issue.rule)
    expect(rules).toContain('secret-token')
    expect(rules).toContain('bearer-token')
    expect(rules).toContain('jwt')
    expect(rules).toContain('private-key')
  })

  it('干净内容零命中，且 base64 不会被误报', () => {
    const text = `${PAGE}<img src="data:image/png;base64,${PNG_1PX.toString('base64')}">`
    expect(privacy.scan(text).clean).toBe(true)
    // 相对路径不是本机路径
    expect(privacy.scan('<img src="assets/a.png"><p>see /docs/readme</p>').clean).toBe(true)
  })

  it('样例被掩码，行号指向真实那一行', () => {
    const text = [
      '<p>第一行</p>',
      '<p>第二行</p>',
      'const k = "sk-abcdefghijklmnopqrstuvwxyz0123"'
    ].join('\n')
    const issue = privacy.scan(text).issues.find((item) => item.rule === 'secret-token')
    expect(issue.line).toBe(3)
    expect(issue.sample).not.toContain('abcdefghijklmnopqrstuvwxyz')
    expect(issue.sample).toContain('…')
  })

  it('问题数有上限', () => {
    const text =
      'http://localhost:1 http://localhost:2 http://localhost:3 http://localhost:4 '.repeat(10)
    expect(privacy.scan(text).issues.length).toBeLessThanOrEqual(privacy.MAX_ISSUES)
  })
})

describe('资源内联', () => {
  function seed() {
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(root, 'assets', 'dot.png'), PNG_1PX)
    fs.writeFileSync(path.join(root, 'assets', 'a.css'), 'body{background:url(dot.png)}')
    return root
  }

  it('把图片与样式表换成一体的 data URI', () => {
    seed()
    const result = bundle.bundleHtml({
      dir: root,
      html: '<!doctype html><html><head><link rel="stylesheet" href="assets/a.css"></head><body><img src="assets/dot.png"></body></html>'
    })
    expect(result.ok).toBe(true)
    expect(result.html).toContain('data:image/png;base64,')
    expect(result.html).not.toContain('assets/dot.png')
    expect(result.html).not.toContain('<link')
    expect(result.html).toContain('<style>')
    expect(result.stats.assets).toBeGreaterThanOrEqual(1)
    expect(result.stats.stylesheets).toBe(1)
  })

  it('srcset 的每个候选都内联', () => {
    seed()
    const result = bundle.bundleHtml({
      dir: root,
      html: '<img srcset="assets/dot.png 1x, assets/dot.png 2x">'
    })
    expect(result.ok).toBe(true)
    expect(result.html).not.toContain('assets/dot.png')
    expect(result.html).toContain('1x')
    expect(result.html).toContain('2x')
  })

  it('srcset 里的 data URI 不被逗号拆坏', () => {
    const parsed = sanitize.parseSrcset('data:image/png;base64,AAAA 1x, assets/dot.png 2x')
    expect(parsed).toEqual([
      { url: 'data:image/png;base64,AAAA', descriptor: '1x' },
      { url: 'assets/dot.png', descriptor: '2x' }
    ])
    // 拆分正确后，第二项的外链仍然会被抓出来
    const rejected = sanitize.inspect(
      '<img srcset="data:image/png;base64,AAAA 1x, https://evil.test/b.png 2x">'
    )
    expect(rejected.ok).toBe(false)
    expect(rejected.issues.map((issue) => issue.rule)).toContain('external-resource')
  })

  it('拒绝目录穿越：../、百分号编码、绝对路径、UNC 都不读盘', () => {
    seed()
    const cases = [
      '../outside.png',
      '%2e%2e/outside.png',
      'C:/Windows/win.ini',
      '\\\\host\\share\\a.png'
    ]
    for (const ref of cases) {
      expect(bundle.resolveInside(root, ref)).toBeNull()
      const result = bundle.bundleHtml({ dir: root, html: `<img src="${ref}">` })
      expect(result.ok).toBe(false)
    }
  })

  it('扩展名伪造被字节嗅探拦下', () => {
    seed()
    fs.writeFileSync(path.join(root, 'assets', 'fake.png'), 'this is not an image')
    const result = bundle.bundleHtml({ dir: root, html: '<img src="assets/fake.png">' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('无法识别')
  })

  it('strict 缺资源即失败，非 strict 保留原引用并回报缺失', () => {
    seed()
    const html = '<img src="assets/missing.png">'
    const strict = bundle.bundleHtml({ dir: root, html, strict: true })
    expect(strict.ok).toBe(false)
    expect(strict.missing.length).toBe(1)
    const loose = bundle.bundleHtml({ dir: root, html, strict: false })
    expect(loose.ok).toBe(true)
    expect(loose.html).toContain('assets/missing.png')
    expect(loose.stats.missing).toBe(1)
  })

  it('@import 递归内联，环引用不会死循环', () => {
    seed()
    fs.writeFileSync(path.join(root, 'assets', 'b.css'), '@import "a.css";p{color:red}')
    fs.writeFileSync(path.join(root, 'assets', 'loop.css'), '@import "loop.css";q{color:blue}')
    const nested = bundle.bundleHtml({
      dir: root,
      html: '<link rel="stylesheet" href="assets/b.css">'
    })
    expect(nested.ok).toBe(true)
    expect(nested.html).toContain('p{color:red}')
    expect(nested.html).toContain('data:image/png;base64,')

    const loop = bundle.bundleHtml({
      dir: root,
      html: '<link rel="stylesheet" href="assets/loop.css">'
    })
    expect(loop.ok).toBe(false)
  })

  it('CSS 里的 </style> 被转义，不会提前闭合', () => {
    seed()
    fs.writeFileSync(
      path.join(root, 'assets', 'evil.css'),
      'a{content:"</style><script>x</script>"}'
    )
    const result = bundle.bundleHtml({
      dir: root,
      html: '<link rel="stylesheet" href="assets/evil.css">',
      strict: false
    })
    expect(result.ok).toBe(true)
    // 转义后 `</style>` 只作为 CSS 字符串内容存在，不会真的结束样式块
    expect(result.html).not.toContain('</style><script>')
    expect(result.html).toContain('<' + String.raw`\/` + 'style>')
    expect(sanitize.inspect(result.html).ok).toBe(true)
  })

  it('带脚本的 SVG 被拒绝', () => {
    seed()
    fs.writeFileSync(
      path.join(root, 'assets', 'x.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    )
    const result = bundle.bundleHtml({ dir: root, html: '<img src="assets/x.svg">' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('SVG')
  })

  it('单资源超过 4MB 被拒绝', () => {
    seed()
    fs.writeFileSync(
      path.join(root, 'assets', 'big.png'),
      Buffer.concat([PNG_1PX, Buffer.alloc(bundle.MAX_ASSET_BYTES)])
    )
    const result = bundle.bundleHtml({ dir: root, html: '<img src="assets/big.png">' })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('4MB')
  })
})

describe('单文件导出', () => {
  function service() {
    return artifacts.createArtifactService({ root })
  }

  it('导出件自包含：没有外链、没有相对资源、能通过成品检查', () => {
    const svc = service()
    const created = svc.create({ title: '落地页', html: PAGE })
    const dir = path.join(root, created.artifact.id)
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'assets', 'dot.png'), PNG_1PX)
    svc.set(created.artifact.id, {
      html: withBody('<img src="assets/dot.png" alt="">')
    })
    const result = svc.exportHtml(created.artifact.id)
    expect(result.ok).toBe(true)
    expect(result.fileName).toBe('落地页.html')
    expect(result.html).toContain('data:image/png;base64,')
    expect(result.html).not.toMatch(/https?:\/\//)
    expect(result.html).not.toContain('assets/dot.png')
    expect(sanitize.inspect(result.html, { maxBytes: exporter.MAX_EXPORT_BYTES }).ok).toBe(true)
  })

  it('源码含本机路径或密钥时整份拒绝，带 allowSensitive 才放行', () => {
    const svc = service()
    const risky = withBody('<p>C:\\Users\\alice\\secret\\a.html</p>')
    const created = svc.create({ title: '带路径', html: risky })
    const blocked = svc.exportHtml(created.artifact.id)
    expect(blocked.ok).toBe(false)
    expect(blocked.privacy.map((issue) => issue.rule)).toContain('machine-path')

    const allowed = svc.exportHtml(created.artifact.id, { allowSensitive: true })
    expect(allowed.ok).toBe(true)
    expect(allowed.warnings.length).toBeGreaterThan(0)
  })

  it('资源里的密钥也会被拦下（不只扫页面源码）', () => {
    const svc = service()
    const created = svc.create({ title: '样式带密钥', html: PAGE })
    const dir = path.join(root, created.artifact.id)
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'assets', 'k.css'),
      '/* token: sk-abcdefghijklmnopqrstuvwxyz0123 */ body{color:red}'
    )
    svc.set(created.artifact.id, { html: '<link rel="stylesheet" href="assets/k.css">' })
    const blocked = svc.exportHtml(created.artifact.id)
    expect(blocked.ok).toBe(false)
    expect(blocked.privacy.some((issue) => issue.rule === 'secret-token')).toBe(true)
  })

  it('危险源码不进入导出流程', () => {
    const svc = service()
    const created = svc.create({ title: 'x', html: PAGE })
    // 直接改盘：模拟"文件被手工换掉"
    fs.writeFileSync(
      path.join(root, created.artifact.id, 'pages', 'index.html'),
      withBody('<script>evil()</script>')
    )
    const result = svc.exportHtml(created.artifact.id)
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('script')
  })

  it('文件名去掉路径分隔符，不会写到目录外', () => {
    expect(exporter.fileNameFor('a/b\\c:d')).toBe('a-b-c-d.html')
    expect(exporter.fileNameFor('   ')).toBe('草图.html')
    expect(exporter.fileNameFor(undefined)).toBe('草图.html')
  })

  it('写盘走临时文件，失败不留半截内容', () => {
    const target = path.join(root, 'out.html')
    const written = exporter.writeExport(target, '<p>x</p>')
    expect(written.ok).toBe(true)
    expect(fs.readFileSync(target, 'utf8')).toBe('<p>x</p>')
    expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toHaveLength(0)

    const bad = exporter.writeExport(path.join(root, 'no-such-dir', 'a.html'), '<p>x</p>')
    expect(bad.ok).toBe(false)
  })

  it('render 也会内联，但缺资源时不阻断预览', () => {
    const svc = service()
    const created = svc.create({ title: '预览', html: withBody('<img src="assets/none.png">') })
    const rendered = svc.render(created.artifact.id)
    expect(rendered.ok).toBe(true)
    expect(rendered.payload.missing).toBe(1)
    expect(rendered.payload.html).toContain('assets/none.png')
  })
})
