// 从项目导入：把一个「跑得起来」的页面抓成静态草图。
//
// 思路与 Onlook 的 import_artifact 不同：它们直接拿源码，我们拿**渲染后的 DOM**。
// 原因是草图只支持静态内容——源码里凡是靠脚本生成的结构，抓源码都会丢；
// 而渲染后的 DOM 已经是最终形态，剥掉脚本就是一份可用的静态快照。
//
// 安全边界（这是本模块最关键的部分）：
// - 只允许 http(s) 且必须指向本机地址（127.0.0.1 / localhost / ::1）——
//   导入是"抓用户自己的 dev server"，不是"抓任意网站"；
// - 抓取窗口 sandbox + contextIsolation + 无 nodeIntegration，且不给任何分区持久化；
// - 抓完先剥离 `<script>`、内联事件、`<link rel=preload/modulepreload>` 与 `<base>`，
//   再把跨源图片转为占位（不下载它站资源，避免把第三方内容带进导出件）；
// - 最后仍走一遍 `sanitize.inspect`，剥离没覆盖到的写法一律整份拒绝。
const { BrowserWindow } = require('electron')

const FETCH_TIMEOUT_MS = 20000

/** 只认本机 http(s)：`hostname` 必须是回环家族，端口不限。 */
function localUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase()
  const loopback =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  return loopback ? url.toString() : null
}

/**
 * 在离屏窗口里加载页面并取回最终 DOM。
 * 只等 `did-finish-load`，不额外等"网络空闲"——dev server 的 HMR 长连接永远不会空闲。
 */
async function captureDom(url, { timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false
    }
  })
  let timer = null
  try {
    const loaded = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('抓取超时')), timeoutMs)
      win.webContents.once('did-finish-load', () => resolve())
      win.webContents.once('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
        if (!isMainFrame) return
        reject(new Error(`加载失败（${code}）：${desc}`))
      })
    })
    await win.loadURL(url)
    await loaded
    const html = await win.webContents.executeJavaScript('document.documentElement.outerHTML')
    const size = await win.webContents.executeJavaScript(
      '({width: Math.max(document.documentElement.scrollWidth, innerWidth), height: Math.max(document.documentElement.scrollHeight, innerHeight)})'
    )
    return { ok: true, html: String(html || ''), width: size.width, height: size.height }
  } catch (error) {
    return { ok: false, reason: String((error && error.message) || error) }
  } finally {
    if (timer) clearTimeout(timer)
    if (!win.isDestroyed()) win.destroy()
  }
}

const SCRIPT_TAG = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi
const SCRIPT_SELF = /<script\b[^>]*\/>/gi
const PRELOAD_LINK = /<link\b[^>]*\brel\s*=\s*["']?(?:preload|modulepreload|prefetch)["']?[^>]*>/gi
const BASE_TAG = /<base\b[^>]*>/gi
const INLINE_EVENT = /\son[a-z]+\s*=\s*(["'])[\s\S]*?\1/gi
const INLINE_EVENT_UNQUOTED = /\son[a-z]+\s*=\s*[^\s>]+/gi

/**
 * 把渲染后的 DOM 变成"静态草图"：
 * 剥脚本、剥预加载、剥 `<base>`、去内联事件。
 * 这不是安全底线（底线是后面的 `sanitize.inspect`），而是"让合法的页面尽量能导入"。
 */
function staticize(html) {
  let out = String(html == null ? '' : html)
  out = out.replace(SCRIPT_TAG, '')
  out = out.replace(SCRIPT_SELF, '')
  out = out.replace(PRELOAD_LINK, '')
  out = out.replace(BASE_TAG, '')
  out = out.replace(INLINE_EVENT, '')
  out = out.replace(INLINE_EVENT_UNQUOTED, '')
  // 去掉 `javascript:` 链接：这类链接在草地里没有意义，留着只会让整份被拒
  out = out.replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1=$2#$2')
  return out
}

/**
 * 跨源图片换占位：不把第三方内容带进导出件。
 * 同源相对路径保留（由 bundle 内联），`data:` 保留。
 */
function neutralizeForeignAssets(html, origin) {
  return String(html || '').replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
    (all, head, quote, src) => {
      const value = String(src).trim()
      if (!value || value.startsWith('data:') || value.startsWith('/') || value.startsWith('.')) {
        return all
      }
      if (!/^https?:/i.test(value)) return all
      try {
        const url = new URL(value)
        if (origin && url.origin === origin) return all
      } catch {
        return all
      }
      // 外站图片：留一个同尺寸占位，而不是去下载它
      return `${head}${quote}data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=`
    }
  )
}

/**
 * 完整导入：抓 → 静态化 → 中立化外部资源 → 交给调用方落盘。
 * 返回 `{ ok, html, width, height, sourceUrl, warnings }`。
 */
async function importPage({ url, timeoutMs } = {}) {
  const safe = localUrl(url)
  if (!safe) return { ok: false, reason: '只能导入本机 http(s) 地址（127.0.0.1 / localhost）' }
  const captured = await captureDom(safe, { timeoutMs })
  if (!captured.ok) return captured
  const origin = new URL(safe).origin
  const warnings = []
  let html = staticize(captured.html)
  const before = (captured.html.match(SCRIPT_TAG) || []).length
  if (before > 0) warnings.push(`已剥离 ${before} 处脚本`)
  html = neutralizeForeignAssets(html, origin)
  return {
    ok: true,
    html,
    width: captured.width,
    height: captured.height,
    sourceUrl: safe,
    warnings
  }
}

module.exports = {
  FETCH_TIMEOUT_MS,
  localUrl,
  captureDom,
  staticize,
  neutralizeForeignAssets,
  importPage
}
