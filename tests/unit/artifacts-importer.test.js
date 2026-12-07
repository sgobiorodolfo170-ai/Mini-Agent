import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const importer = require('../../electron/main/artifacts/importer')

describe('从项目导入：地址白名单', () => {
  it('放行本机回环的 http(s)', () => {
    expect(importer.localUrl('http://127.0.0.1:5173/')).toBe('http://127.0.0.1:5173/')
    expect(importer.localUrl('http://localhost:3000/a?b=1')).toBe('http://localhost:3000/a?b=1')
    expect(importer.localUrl('http://[::1]:8080/')).toBe('http://[::1]:8080/')
    expect(importer.localUrl('https://127.0.0.1/')).toBe('https://127.0.0.1/')
    // 127/8 整段都算本机
    expect(importer.localUrl('http://127.5.6.7:9000/')).toBe('http://127.5.6.7:9000/')
  })

  it('拒绝外网、非 http 协议与畸形地址', () => {
    for (const bad of [
      'https://example.com',
      'http://192.168.1.10:8080',
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'not a url',
      '',
      null
    ]) {
      expect(importer.localUrl(bad), String(bad)).toBe(null)
    }
  })

  it('拒绝伪装成本机的域名', () => {
    // localhost.evil.com 的 hostname 不是 localhost
    expect(importer.localUrl('http://localhost.evil.com/')).toBe(null)
    expect(importer.localUrl('http://127.0.0.1.evil.com/')).toBe(null)
  })
})

describe('从项目导入：静态化', () => {
  const PAGE = `<!doctype html><html><head>
    <script src="/main.js"></script>
    <script>console.log(1)</script>
    <link rel="preload" href="/font.woff2" as="font">
    <link rel="modulepreload" href="/chunk.js">
    <base href="/app/">
    <style>h1{color:#333}</style>
  </head><body>
    <div onclick="doIt()" class="box">hello</div>
    <button onmouseover='x()'>go</button>
    <a href="javascript:void(0)">noop</a>
    <img src="/logo.png">
  </body></html>`

  it('剥掉脚本、预加载与 base，保留样式与结构', () => {
    const out = importer.staticize(PAGE)
    expect(out).not.toContain('<script')
    expect(out).not.toContain('console.log(1)')
    expect(out).not.toContain('<link rel="preload"')
    expect(out).not.toContain('modulepreload')
    expect(out).not.toContain('<base')
    expect(out).toContain('h1{color:#333}')
    expect(out).toContain('class="box"')
    expect(out).toContain('hello')
  })

  it('去掉内联事件与 javascript: 链接', () => {
    const out = importer.staticize(PAGE)
    expect(out).not.toMatch(/\sonclick=/i)
    expect(out).not.toMatch(/\sonmouseover=/i)
    expect(out).not.toContain('javascript:')
    // 链接还在，只是指向 #
    expect(out).toContain('href="#"')
  })

  it('自闭合 script 与无引号事件也清掉', () => {
    const out = importer.staticize('<div><script src="a.js" /><img src=x onerror=alert(1)></div>')
    expect(out).not.toContain('<script')
    expect(out).not.toMatch(/onerror=/i)
  })
})

describe('从项目导入：外部资源中立化', () => {
  it('外站图片换成占位 data URI，不下载', () => {
    const out = importer.neutralizeForeignAssets(
      '<img src="https://cdn.example.com/a.png">',
      'http://127.0.0.1:5173'
    )
    expect(out).toContain('data:image/svg+xml;base64,')
    expect(out).not.toContain('cdn.example.com')
  })

  it('同源绝对地址、相对路径与 data URI 原样保留', () => {
    const same = '<img src="http://127.0.0.1:5173/a.png">'
    expect(importer.neutralizeForeignAssets(same, 'http://127.0.0.1:5173')).toBe(same)
    const relative = '<img src="/a.png"><img src="./b.png"><img src="data:image/png;base64,AA">'
    expect(importer.neutralizeForeignAssets(relative, 'http://127.0.0.1:5173')).toBe(relative)
  })
})
