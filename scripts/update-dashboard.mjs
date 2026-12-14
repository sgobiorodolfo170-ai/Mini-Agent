#!/usr/bin/env node
/**
 * 项目概览看板生成器 —— docs/项目概览看板.html
 *
 * 用法：node scripts/update-dashboard.mjs  （或 npm run dashboard）
 *
 * 动态采集（每次运行重新读取）：
 *   - package.json：版本号、npm scripts、依赖清单
 *   - git：最近提交、分支领先状态、版本标签
 *   - docs/*.md：文档清单、标题、修改时间
 *   - docs/待办与遗留问题.md：待办条目与状态解析
 *   - docs/开发计划.md：里程碑总览表
 *
 * 静态内容（架构、决策、风险、路线等）：直接维护本文件中的 CURATED 常量，改完重跑即可。
 * 生成后自检：全部锚点存在、文档链接有效、最小字号不低于 14px。
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const OUT = path.join(ROOT, 'docs', '项目概览看板.html')

/* ---------------- 小工具 ---------------- */
const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const pad = (n) => String(n).padStart(2, '0')
const nowStamp = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

function git(args, fallback = '') {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim()
  } catch {
    return fallback
  }
}

/* ---------------- 动态采集 ---------------- */
function collectPkg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

function collectCommits(n = 12) {
  const out = git([
    'log',
    `-${n}`,
    '--pretty=format:%h%x09%ad%x09%an%x09%s',
    '--date=format:%Y-%m-%d %H:%M'
  ])
  if (!out) return []
  return out.split('\n').map((line) => {
    const [hash, date, author, subject] = line.split('\t')
    return { hash, date, author, subject }
  })
}

function collectBranch() {
  const st = git(['status', '-sb'])
  const m = st.match(/##\s+(\S+)\.\.\.(\S+)(?:\s+\[(.+)\])?/)
  if (!m) return null
  return { head: m[1], upstream: m[2], note: m[3] || '' }
}

function collectTags() {
  const out = git(['tag', '-l'])
  if (!out) return []
  return out
    .split('\n')
    .filter(Boolean)
    .map((t) => ({
      tag: t,
      date: git(['log', '-1', '--format=%ad', '--date=format:%Y-%m-%d', t]) || '—'
    }))
}

const DOC_DESC = {
  '需求文档.md': '功能范围、非功能需求、里程碑、开放问题、风险',
  '技术设计.md': '架构、关键流程、数据模型、IPC 接口、安全设计、远程接入',
  '开发计划.md': 'M0–M5 任务拆解、验收标准、后续增量、开放问题跟进',
  '完成报告.md': '交付总览、里程碑实现、缺陷修复、修订历史',
  '自动更新.md': 'electron-updater 链路、发版流程、签名与故障排查',
  '待办与遗留问题.md': '已知未做 / 未做全事项的集中登记（看板待办数据源）',
  '内置浏览器研发契约.md': '浏览器状态、IPC、Agent 工具、安全边界、回滚与限制',
  '四级权限模型落地方案-2026-11-27.md': '四级权限模型决策（D1–D7）与实施记录',
  '四级权限模型实施交接-2026-11-27.md': '四级权限模型实施交接记录',
  '项目沙箱机制引入方案-2026-11-28.md': '命令沙箱设计与阶段 0–3 实施记录、已知边界与遗留',
  '命令策略与审批升级方案-2026-12-07.md':
    'P1-3/P1-4：命令解析、声明式规则、作用域审批与撤销、路径升级',
  '远程权限与公网开放实施-2026-11-27.md': '远程四档透传与公网防火墙实施记录',
  '自主推进路线图-P11-P15.md': 'P11–P15 阶段路线图（DAG/动态节点/全文检索/同步/电脑操作）',
  'Onlook画布引入方案-2026-12-03.md': '画布调研结论、四方案对比、D1–D5 决策与实施记录',
  'Artifact草图功能立项-2026-12-06.md': '画布外静态草图的模型、安全边界、接口与实施记录',
  '会话管理与任务分派完整方案-2026-11-23.md': '会话管理与任务分派方案设计',
  '桌面端Agent局域网远程控制完整落地方案.md': '局域网远程控制完整落地方案',
  '前端布局与易用性整改报告-2026-11-20.md': '前端整改验收报告（2026-11-20 快照）',
  '前端视觉与布局整改方案-2026-11-20.md': '前端视觉与布局整改方案（2026-11-20 快照）',
  '方案四-实施报告-2026-11-22.md': '方案四（内置浏览器）实施报告',
  'Codex对比评估-2026-12-07.md': '与 Codex 的能力对比评估',
  'AgentComposer-交付说明-2026-11-20.md': 'AgentComposer 输入框交付说明',
  '开发计划.md备注': ''
}

function collectDocs() {
  const dir = path.join(ROOT, 'docs')
  const res = { files: [], dirs: [] }
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return res
  }
  for (const n of names) {
    const full = path.join(dir, n)
    let st
    try {
      st = fs.statSync(full)
    } catch {
      continue
    }
    if (st.isFile() && n.endsWith('.md')) {
      let title = n.replace(/\.md$/, '')
      try {
        const head = fs.readFileSync(full, 'utf8').slice(0, 2000)
        const m = head.match(/^#\s+(.+)$/m)
        if (m) title = m[1].trim()
      } catch {}
      res.files.push({ name: n, title, mtime: fmtDate(st.mtime), desc: DOC_DESC[n] || '' })
    } else if (st.isDirectory()) {
      res.dirs.push(n)
    }
  }
  res.files.sort((a, b) => b.mtime.localeCompare(a.mtime) || a.name.localeCompare(b.name))
  res.dirs.sort()
  return res
}

/* 待办解析：docs/待办与遗留问题.md */
const TODO_PRIORITY = { 4: '低', 7: '低', 9: '低', 10: '约定' }
const TODO_OVERRIDE = {
  7.1: { status: 'done', note: '已修复（2026-12-07）' },
  10: { status: 'note', note: '口径约定' }
}

function collectFileTodos() {
  const file = path.join(ROOT, 'docs', '待办与遗留问题.md')
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const items = []
  let group = ''
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith('## ')) group = raw.replace(/^##\s+/, '').trim()
    const m = raw.match(/^###\s+(\d+(?:\.\d+)?)\.?\s+(.*)$/)
    if (!m) continue
    let title = m[2].trim()
    let status = 'open'
    let note = ''
    const doneM = title.match(/（([^）]*(?:已完成|已定位并修复|已过时)[^）]*)）/)
    if (title.includes('~~') || doneM) {
      status = 'done'
      note = doneM ? doneM[1] : '已完成'
      title = title
        .replace(/~~+/g, '')
        .replace(/（[^）]*）/g, '')
        .trim()
    } else {
      title =
        title
          .replace(/（[^）]*）$/, '')
          .replace(/`/g, '')
          .trim() || title.replace(/`/g, '').trim()
    }
    const ov = TODO_OVERRIDE[m[1]]
    if (ov) {
      status = ov.status
      note = ov.note
    }
    items.push({
      no: m[1],
      title,
      group: group.replace(/（[^）]*）/g, '').trim(),
      status,
      note,
      priority: TODO_PRIORITY[m[1]] || (status === 'done' ? '—' : '未定'),
      owner: '维护者',
      date: (group.match(/\d{4}-\d{2}-\d{2}/) || [''])[0],
      source: 'docs/待办与遗留问题.md #' + m[1]
    })
  }
  return items
}

/* 来自开发计划 / 沙箱方案的其他待办（手工维护清单） */
const EXTRA_TODOS = [
  {
    no: 'E1',
    title: 'vitest Windows worker 回收竞态（上游 tinypool）待升级复验',
    group: '测试与工程',
    status: 'watch',
    note: '用例全过、崩在 worker 回收阶段；单测保留 forks 池，待 vitest 升级后复验',
    priority: '低',
    owner: '维护者',
    date: '2026-12-07',
    source: 'docs/待办与遗留问题.md #7 补充'
  },
  {
    no: 'E3',
    title: '命令沙箱遗留：域名级联网白名单',
    group: '沙箱边界',
    status: 'done',
    note: '回环 CONNECT 代理 + 防火墙只留代理端口 + 随机 token；联网命令不再能直连任意 443',
    priority: '低',
    owner: '维护者',
    date: '2026-12-10',
    source: 'docs/项目沙箱机制引入方案-2026-11-28.md §11'
  },
  {
    no: 'E4',
    title: '命令沙箱遗留：MCP 走同一管道 / auto_review',
    group: '沙箱边界',
    status: 'done',
    note: 'MCP sandbox:true 走 helper --stdio（联网账号 + Job Object）；auto_review 默认关闭，仅策略无法判定的命令可降档',
    priority: '低',
    owner: '维护者',
    date: '2026-12-10',
    source: 'docs/项目沙箱机制引入方案-2026-11-28.md §11'
  }
]

/* 里程碑解析：docs/开发计划.md §1 里程碑总览 */
function collectMilestones() {
  const file = path.join(ROOT, 'docs', '开发计划.md')
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const sec = text.split(/^##\s+/m).find((s) => s.startsWith('1. 里程碑总览'))
  if (!sec) return []
  const rows = []
  for (const line of sec.split(/\r?\n/)) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|$/)
    if (!m) continue
    if (/^(里程碑|-+)$/.test(m[1].trim())) continue
    rows.push({ name: m[1].trim(), content: m[2].trim(), status: m[3].trim(), accept: m[4].trim() })
  }
  return rows
}

/* ================= CURATED：静态维护内容（改这里，然后重跑本脚本） ================= */

/* —— 项目架构：融合 docs/架构总览.html（2026-12-07）与 docs/项目框架总览.html（2026-11-22 快照） —— */

/* 架构区模块图：纯内联 SVG（无外部资源），颜色跟随看板浅色主题。
   esc() 在下方才定义，这里用独立转义函数避免常量初始化顺序问题。 */
function svgEsc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function svgText(x, y, lines, size, weight, fill) {
  const fs = size || 13
  const fw = weight || '400'
  const color = fill || '#1e293b'
  const body = (Array.isArray(lines) ? lines : [lines])
    .map((line, i) => `<tspan x="${x}" dy="${i === 0 ? 0 : fs + 5}">${svgEsc(line)}</tspan>`)
    .join('')
  return `<text x="${x}" y="${y}" font-size="${fs}" font-weight="${fw}" fill="${color}">${body}</text>`
}

function svgBox(x, y, w, h, title, lines, tone) {
  const fill = tone === 'brand' ? '#eef4ff' : tone === 'warn' ? '#fff7ed' : '#f8fafc'
  const stroke = tone === 'brand' ? '#93c5fd' : tone === 'warn' ? '#fdba74' : '#cbd5e1'
  return (
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${fill}" stroke="${stroke}" stroke-width="1.3"/>` +
    svgText(x + 16, y + 28, [title], 15, '600') +
    svgText(x + 16, y + 54, lines || [], 13, '400', '#5b6b7f')
  )
}

function svgArrow(d, marker, label, lx, ly) {
  const tip = label
    ? `<text x="${lx}" y="${ly}" font-size="12" fill="#5b6b7f">${svgEsc(label)}</text>`
    : ''
  return `<path d="${d}" fill="none" stroke="#94a3b8" stroke-width="1.6" marker-end="url(#${marker})"/>${tip}`
}

function svgFrame(id, height, label, inner) {
  return (
    `<svg class="diagram" viewBox="0 0 960 ${height}" role="img" aria-label="${svgEsc(label)}" xmlns="http://www.w3.org/2000/svg">` +
    `<defs><marker id="${id}" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">` +
    `<path d="M0,0 L8,4 L0,8 z" fill="#94a3b8"/></marker></defs>${inner}</svg>`
  )
}

const SYNC_DIAGRAM = svgFrame(
  'dg-arrow-sync',
  300,
  '同步链路模块图',
  svgBox(20, 70, 210, 150, '桌面 A', [
    'SQLite + outbox',
    '本地写入 → CDC',
    '单写租约 owner/epoch'
  ]) +
    svgBox(
      320,
      50,
      330,
      190,
      '同步服务',
      ['拉取 / 推送 · 幂等', '冲突副本 · 增量游标', '事务落库后广播 canvas:updated'],
      'brand'
    ) +
    svgBox(730, 40, 210, 110, '桌面 B', ['SQLite', '拉取后本地应用']) +
    svgBox(730, 180, 210, 110, '手机 H5', ['离线队列 / 重试', '短期会话']) +
    svgArrow('M230 130 C260 130 285 130 316 130', 'dg-arrow-sync', 'push', 244, 118) +
    svgArrow('M650 110 C685 110 700 95 726 95', 'dg-arrow-sync', 'pull / 广播', 652, 88) +
    svgArrow('M650 190 C685 190 700 235 726 235', 'dg-arrow-sync', 'WSS 增量', 655, 216) +
    svgText(
      20,
      278,
      ['冲突不覆盖：落后 revision 生成冲突副本；界面可批量「全部保留本地 / 全部采用远端」。'],
      13,
      '400',
      '#5b6b7f'
    )
)

const REMOTE_DIAGRAM = svgFrame(
  'dg-arrow-remote',
  320,
  '远程访问模块图',
  svgBox(20, 100, 190, 140, '手机 H5', ['扫码配对', '短期会话 Cookie', 'WSS 同源握手']) +
    svgBox(
      270,
      70,
      250,
      200,
      '远程服务 Fastify',
      ['HTTPS + WSS', '静态 H5 / 限流 / 审计', 'Host / Origin 校验'],
      'brand'
    ) +
    svgBox(590, 40, 170, 110, '认证 / RBAC', ['设备授权 / 撤销', 'auth_version']) +
    svgBox(590, 180, 170, 110, 'ApprovalService', ['四档权限透传', '参数一致性 / 幂等']) +
    svgBox(820, 110, 120, 140, 'Agent Run', ['命令 / 工具', '审计双表']) +
    svgArrow('M210 170 C235 170 250 170 266 170', 'dg-arrow-remote', 'HTTPS/WSS', 190, 158) +
    svgArrow('M520 120 C550 120 565 95 586 95', 'dg-arrow-remote', 'Cookie', 532, 82) +
    svgArrow('M520 220 C550 220 565 235 586 235', 'dg-arrow-remote', 'RPC', 535, 208) +
    svgArrow('M760 95 C790 95 800 130 816 145', 'dg-arrow-remote', 'grants', 770, 82) +
    svgArrow('M760 235 C790 235 800 200 816 195', 'dg-arrow-remote', '批准', 772, 252) +
    svgText(
      20,
      298,
      ['TLS 是高危能力启用的硬门禁；远程只读 / 自主档位与桌面矩阵一致，不放大权限。'],
      13,
      '400',
      '#5b6b7f'
    )
)

const SANDBOX_DIAGRAM = svgFrame(
  'dg-arrow-sandbox',
  330,
  '命令沙箱边界模块图',
  svgBox(20, 90, 210, 130, 'run_command / MCP', ['PowerShell 命令', 'MCP stdio（sandbox:true）']) +
    svgBox(
      280,
      60,
      250,
      190,
      'sandbox-helper.exe',
      ['CreateProcessWithLogonW', 'DPAPI 解密密码', 'Job Object 回收子进程'],
      'brand'
    ) +
    svgBox(590, 40, 180, 100, '离线账号', ['防火墙出入站全禁', '授权目录 ACL'], 'warn') +
    svgBox(590, 180, 180, 100, '联网账号', ['只允许回环代理端口', '无直连 80/443'], 'warn') +
    svgBox(820, 180, 120, 100, '白名单代理', ['127.0.0.1:17890', '域名 allowlist']) +
    svgBox(820, 40, 120, 100, '互联网', ['仅清单域名', '其余 403']) +
    svgArrow('M230 155 C250 155 260 155 276 155', 'dg-arrow-sandbox', '启动', 238, 143) +
    svgArrow('M530 110 C555 110 570 90 586 90', 'dg-arrow-sandbox', '普通命令', 536, 78) +
    svgArrow('M530 200 C555 200 570 230 586 230', 'dg-arrow-sandbox', '联网命令', 536, 218) +
    svgArrow('M770 230 C790 230 800 230 816 230', 'dg-arrow-sandbox', 'HTTP_PROXY', 776, 218) +
    svgArrow('M880 180 C880 160 880 150 880 144', 'dg-arrow-sandbox', '放行', 892, 165) +
    svgText(
      20,
      300,
      ['授权目录 ACL：目录外写拒绝、.git 只读；代理未启动或防火墙未升级 → 命令 fail closed。'],
      13,
      '400',
      '#5b6b7f'
    )
)

const ARCH = [
  {
    t: '架构主线',
    src: 'docs/架构总览.html（2026-12-07）',
    up: '2026-12-07',
    body: `<p>三进程 Electron 架构：渲染层只做 UI，模型网关、Agent 运行时、RAG 与系统集成全部收敛在主进程，SQLite 单文件落盘。</p>
      <p>渲染层经 preload 暴露的 <code>window.api</code>（contextIsolation · sandbox）以命名空间 IPC 调用主进程；各模块落库、RAG 调 /embeddings、系统集成钩子等次级连线并入节点说明，图示只画主干连线。</p>`
  },
  {
    t: '进程与窗口',
    src: 'docs/架构总览.html（2026-12-07）',
    up: '2026-12-07',
    body: `<ul>
      <li>主窗口 · 快速输入窗（Alt+Space，预创建 ≤300ms 唤起）· 悬浮球 · 框选截屏层（Alt+S）。</li>
      <li>contextIsolation + sandbox，preload 按窗注入最小 API 面。</li>
      <li>关闭主窗隐藏至托盘，托盘「退出」才真退出。</li>
    </ul>`
  },
  {
    t: '四个窗口，一份桥',
    src: 'docs/项目框架总览.html（2026-11-22 快照）',
    up: '2026-11-22',
    body: `<p>preload 打包成单入口，靠 additionalArguments 传 <code>--bridge=main|quick|ball|capture</code> 决定暴露哪一组 API。沙箱 preload 禁止加载相对路径 chunk——早先的多入口产物会让 window.api 整个消失，单入口不只是省文件数。</p>
      <ul>
        <li><b>主窗口</b>：1280×840（最小 980×640），会话 / 知识库 / 智能任务 / 设置四个视图同窗切换、不做路由跳转；监听 14 个主进程广播频道。</li>
        <li><b>快速面板</b>：760×520 无边框置顶跳过任务栏，启动即预创建，Alt+Space 直接 show；只有会话列表、发消息、中止与剪贴板写入；隐藏而非销毁。</li>
        <li><b>悬浮球</b>：56×56 透明置顶窗口，API 面只有 activate 与 hide，点击转交主进程唤起快速面板；设置里可整体关闭。</li>
        <li><b>框选截屏层</b>：按光标所在显示器 bounds 铺满，Alt+S 触发；只回传矩形与取消，截图由主进程转 data URL；Esc / 右键取消并销毁。</li>
      </ul>
      <p><b>设计取舍</b>：四窗 webPreferences 完全一致（contextIsolation: true · nodeIntegration: false · sandbox: true · spellcheck: false），权限差异只体现在 preload 暴露的 API 面上——快速面板拿不到 kb:*，悬浮球连 settings 都没有；即使某窗被注入脚本，能触达的主进程能力也被限制在自己那片。</p>`
  },
  {
    t: '模块分布',
    src: 'docs/项目框架总览.html（2026-11-22 快照，行数按文件逐行统计）',
    up: '2026-11-22',
    body: `<p>78 个源文件、13,368 行（口径：electron/** 与 src/** 下 .js/.vue/.css，不含 tests、e2e、scripts 与构建产物）。横条按真实行数等比缩放。</p>
      {BARS}
      <ul>
        <li>主进程 41 文件 / 7,270 行，其中 agent 子系统 2,575 行（19.3%）；模块间 require 直接组合，无 DI 容器、无事件总线，跨窗口推送才走 notify.broadcast。</li>
        <li>渲染层 37 文件 / 6,098 行；Store 层 1,240 行——db.js 275 行包住全部表与迁移，repos.js 896 行单一仓储按表分段。</li>
        <li>纯函数占比：loop / scheduler / chunk / search 均为无 I/O 纯函数、依赖注入——单测能大规模覆盖的结构前提。</li>
        <li>ChatView 949 行、SettingsView 1,208 行是当前两个最大单文件。</li>
      </ul>`
  },
  {
    t: 'IPC 契约',
    src: 'docs/项目框架总览.html（2026-11-22 快照，按源码正则计数）',
    up: '2026-11-22',
    body: `<p>77 个 ipcMain.handle、20 个命名空间，全部请求-响应式；主进程主动推送走 notify.broadcast（15 个广播频道，另有 quick:activated / quick:selection 定向发快速面板）。主窗 preload 只包装 74 个方法，capture:*、win:hide、autostart、hotkeys 合并进 app 命名空间，避免渲染层直面内部频道名。</p>
      <ul>
        <li><b>↓ 请求</b>：inv 先做 JSON.parse(JSON.stringify()) 深拷贝——Vue 响应式 Proxy 过不了 contextBridge 的结构化克隆，不剥掉会在序列化阶段静默失败。</li>
        <li><b>↑ 推送</b>：on(channel, cb) 返回取消函数，视图卸载时调用即可解绑。</li>
        <li>渲染层没有 send 通道只有 invoke，主进程回复带 Promise 结果或异常，前端直接 try/catch；流式回复不走这个方向，由主进程经 chat:event 反复推送。</li>
      </ul>`
  },
  {
    t: 'Agent 运行时',
    src: 'docs/项目框架总览.html（2026-11-22 快照）；工具数量以源码为准',
    up: '2026-11-22',
    body: `<p>一个模型调用驱动的 while 循环，每步拿到 tool_calls 先过闸门再执行。loop.js 90 行且不含 I/O——模型调用、工具表、决策函数、执行函数全部外部注入，整条循环可被单测直接驱动。</p>
      <ul>
        <li><b>工具分组（快照 27 个）</b>：文件与检索 6（list_dir / read_file / search_files / grep_files / write_file / edit_file）；执行与网络 4（run_command / web_fetch / web_search / open_url）；子会话 6（create / send / status / wait / result / list）；浏览器与 MCP 6（navigate / click / type / close / list / call）；杂项 5（update_todo / save_memory / spawn_agent / 剪贴板读与写）。</li>
        <li><b>权限与安全</b>：有效权限 = 父权限 ∩ 子 mandate ∩ 应用策略，子永不比父宽；10 个高风险工具缺显式授权默认拒绝；路径校验规范化 + 大小写归一 + relative 兜底防穿越；深度上限 2（人工 → 子 → 孙）；同一会话有在途流拒绝再发；权限继承不提权（full → full，其余 → autonomous）；被拒写审计事件。</li>
        <li><b>钩子</b>：notify / log / block 三个动作；block 只能把允许改成拒绝，无法把需确认的写操作放行，不会成为绕过确认的通道；钩子只来自用户写入的设置项，模型无法自行注册。</li>
        <li><b>事件</b>：只在内存留存不落库（写库拖慢流式路径），每条带单调递增 seq，前端断线用 events:since(seq) 增量补拉。</li>
      </ul>`
  },
  {
    t: '数据层',
    src: 'docs/项目框架总览.html（2026-11-22 快照）+ docs/开发计划.md v0.6',
    up: '2026-12-07',
    body: `<p>node:sqlite（Electron 45 内置 Node 24.22），无需编译原生模块。</p>
      <ul>
        <li><b>核心表（快照 13 张）</b>：settings / providers / api_keys / key_events / projects / conversations / messages / kbs / kb_documents / kb_chunks / kb_embeddings / agent_runs / agent_tool_calls——覆盖键值配置、供应商与 Key 审计、会话树（parent_id · origin）、切块与 Float32 向量 BLOB、Run 与工具调用审计。</li>
        <li><b>schema 迁移</b>：v5 时代即四段迁移、先 columnExists 再 ALTER TABLE，老库任何版本都能补齐；当前 <b>v24</b>（开发计划 v0.6）——v18 起 outbox CDC、单写租约、幂等、冲突副本与远程 API，其后新增远程表、权限列、沙箱审计列（v22）、画布三表与冲突原因列（v24）。</li>
        <li><b>Run 状态机只许前进</b>：终态 done / stopped / error / max_steps / transferred 一律不可再转；每条 UPDATE 带 version + status 双重条件，并发写只成功一次，被拒写 stderr 留痕。</li>
        <li><b>密钥落盘三级</b>：safeStorage 异步（Windows DPAPI）→ 已弃用同步接口 → 带标记 base64 明文；三种格式可区分，不会把明文当密文解；渲染层只见末四位。已踩坑：Electron 45 decryptStringAsync 返回 {shouldReEncrypt, result} 包装对象，须归一化，否则鉴权头变 Bearer [object Object]。</li>
        <li><b>备份</b>：exporter.js 固定表序导出（先子表后父表避免外键顺序问题），导入全量替换；加密函数由调用方注入，vitest 可跑。</li>
      </ul>`
  },
  {
    t: '渲染层',
    src: 'docs/项目框架总览.html（2026-11-22 快照）',
    up: '2026-11-22',
    body: `<p>7 个 Pinia store（chat / agent / sessions / kb / projects / settings / ui）+ 4 个视图 + 13 个组件。业务数据收敛在 store，store 经 window.api 落到 IPC；选目录、选文件、导出对话、发起截屏等纯系统能力由视图直调，不进业务状态。</p>
      <ul>
        <li><b>会话视图</b>：列表按置顶 / 项目 / 最近三段分组（宽 220–320px 可拖）；流式渲染 + Markdown + 代码高亮；知识库引用卡片带 [n] 角标；发送区已重做为 AgentComposer。</li>
        <li><b>知识库</b>：建库选嵌入来源（本地模型或远程 /embeddings）；导入带 kb:progress 进度；文档 pending / 成功 / 失败可分别重建。</li>
        <li><b>智能任务</b>：运行列表 + 工具调用日志回放；确认请求卡片排队、超时自动收起；子会话看板轮询 + 事件双通道。</li>
        <li><b>设置</b>：模型 / 会话 / 知识库 / 快捷键 / 数据五分组；供应商与 Key 的增删探测都在这一页；采样参数为全局配置。</li>
        <li><b>AgentComposer 拆六个文件</b>：外壳、输入区、菜单（ComposerMenu 127 行，键盘上下选择）、状态栏（24 行）、状态胶囊（29 行用量环）、样式表（agent-composer.css 473 行独立维护）；菜单宽度 min-width 236px / max-width 300px 夹住，靠 flex 适配窄窗，不依赖 JS 断点。</li>
      </ul>`
  },
  {
    t: '设计画布与 Artifact 草图（新增模块）',
    src: 'docs/架构总览.html（2026-12-07）',
    up: '2026-12-07',
    body: `<p>四个主进程模块 + 22 个 Agent 工具（该文档口径）。主窗口沙箱与 webviewTag: false 均保持不变：帧用 WebContentsView，草图用 sandbox="" 的 iframe。</p>
      <p>所有画布写入都是 CanvasOp 经 applyOps 原子应用，撤销 / 重做与界面同步由此成立；帧是原生视图，只在未选中时用 shield 接点击。</p>`
  },
  {
    t: '质量基线（当前与演进）',
    src: 'README.md（2026-12-08）· docs/架构总览.html · docs/项目框架总览.html · docs/项目分析-2026-11-20.html',
    up: '2026-12-08',
    body: `<p><b>当前基线（README，2026-12-08）</b>：1275 单测 / 114 文件全过；mock E2E 覆盖更新入口；ESLint 0。</p>
      <ul>
        <li><b>历史快照（不回填口径）</b>：1128 / 100 文件（架构总览，2026-12-07）；427 / 49 文件，函数覆盖率 70.81% 未达 73% 门槛（框架总览，2026-11-22）；243 / 30 文件（项目分析，2026-11-20）。</li>
        <li><b>覆盖口径</b>：electron/**、src/common、src/stores；Vue 组件与窗口入口由 E2E 兜底。低覆盖点是纯 Electron 运行时依赖（preload 四个 bridge 构造器、desktopCapturer 等）。</li>
        <li><b>E2E</b>：playwright-core 驱动真实应用（含原生模块 ABI）；mock 套件进 CI，real-provider 不进 CI；e2e 全量允许记录在案的环境性既有失败（2 项 UIA 真机用例）。</li>
        <li><b>防回退</b>：coverage thresholds；僵尸流防护（启动把遗留 streaming 消息收敛为 stopped）。</li>
      </ul>`
  },
  {
    t: '同步链路（模块图）',
    src: 'sync/* · outbox CDC · 冲突原因枚举',
    up: '2026-12-10',
    body: `<p>同步只做数据层搬运：本地写入先落 outbox，再由单写租约决定谁推；接收端落库后广播，画布不需要手动刷新。</p>
      ${SYNC_DIAGRAM}
      <p class="mut">关键边界：冲突不覆盖，落后 revision 生成冲突副本；冲突原因枚举由主进程统一下发，界面不再维护第二份文案。</p>`
  },
  {
    t: '远程访问（模块图）',
    src: 'remote/* · 四级权限模型 · 自动更新',
    up: '2026-12-10',
    body: `<p>手机 H5 与桌面共用同一套权限矩阵：远程只能收紧、不能放大；高风险动作仍走 ApprovalService。</p>
      ${REMOTE_DIAGRAM}
      <p class="mut">TLS 与证书是远程高危能力的硬门禁；设备撤销、审批抢占、参数一致性都由服务端裁决。</p>`
  },
  {
    t: '命令沙箱边界（模块图）',
    src: 'agent/sandbox/* · setup-script · net-proxy',
    up: '2026-12-10',
    body: `<p>命令与 MCP 子进程统一经 helper 落到专用账号：离线账号断网，联网账号只留本机白名单代理；代理未启动或防火墙未升级时 fail closed。</p>
      ${SANDBOX_DIAGRAM}
      <p class="mut">文件边界由 ACL 承担（授权目录可写、.git 只读、目录外拒绝）；域名白名单由应用内回环代理执行，随机 token 只注入沙箱环境。</p>`
  }
]

/* 模块分布横条（真实行数等比，来自框架总览快照） */
const MODULE_BARS = [
  { label: '主进程（electron/）', note: '41 文件 · 7,270 行 · 54.4%', pct: 54.4, cls: 'bar-main' },
  { label: '渲染层（src/）', note: '37 文件 · 6,098 行 · 45.6%', pct: 45.6, cls: 'bar-render' },
  { label: '其中：agent 子系统', note: '2,575 行 · 占全仓 19.3%', pct: 19.3, cls: 'bar-agent' },
  {
    label: '其中：Store 层',
    note: 'db.js 275 行 + repos.js 896 行 = 1,240 行',
    pct: 9.3,
    cls: 'bar-store'
  }
]

/* —— 技术栈（版本号从 package.json 动态读取） —— */
const STACK = [
  {
    layer: '桌面框架',
    name: 'Electron',
    dep: 'electron',
    note: '内置 Node 24.22：node:sqlite、safeStorage、desktopCapturer',
    src: 'package.json · 架构总览'
  },
  {
    layer: '前端框架',
    name: 'Vue 3 + Pinia',
    dep: 'vue',
    note: '7 个 Pinia store；同窗视图切换、无路由跳转',
    src: 'package.json · 框架总览'
  },
  {
    layer: '构建链',
    name: 'electron-vite + Vite',
    dep: 'electron-vite',
    note: '多窗口入口；preload 单入口 --bridge',
    src: 'package.json · 框架总览'
  },
  {
    layer: '样式',
    name: 'Tailwind CSS',
    dep: 'tailwindcss',
    note: 'PostCSS + autoprefixer；另有独立 agent-composer.css',
    src: 'package.json'
  },
  {
    layer: '存储',
    name: 'node:sqlite',
    dep: '',
    note: 'SQLite 单文件，schema v24，软删 + 同步预留字段',
    src: 'README · 开发计划 v0.6'
  },
  {
    layer: '向量检索',
    name: 'faiss-node',
    dep: 'faiss-node',
    note: 'IndexFlatIP 内存缓存；早期纯 JS 余弦已演进',
    src: 'package.json · 开发计划'
  },
  {
    layer: '本地嵌入',
    name: 'onnxruntime-node + BGE',
    dep: 'onnxruntime-node',
    note: '仅 CPU EP，kbEmbedCpuLevel low/mid/high；远程嵌入走 OpenAI 兼容 /embeddings',
    src: 'README · 开发计划'
  },
  {
    layer: '文档解析',
    name: 'mammoth · pdfjs-dist · markdown-it · highlight.js',
    dep: 'mammoth',
    note: 'docx / pdf / md / txt 纯 JS 抽取；MD 渲染与代码高亮',
    src: 'package.json · 项目分析'
  },
  {
    layer: '远程接入',
    name: 'fastify + ws + qrcode',
    dep: 'fastify',
    note: '@fastify/static / @fastify/cookie；手机 H5 远程访问与审批',
    src: 'package.json'
  },
  {
    layer: '校验与加密',
    name: 'zod + node-forge + safeStorage',
    dep: 'zod',
    note: 'Key 经 DPAPI 加密落库，渲染层只见末四位',
    src: 'package.json · 框架总览'
  },
  {
    layer: '自动更新',
    name: 'electron-updater',
    dep: 'electron-updater',
    note: 'GitHub Releases 发布链路；latest.yml 资产名强一致',
    src: 'package.json · AGENTS.md'
  },
  {
    layer: '电脑操作',
    name: 'native/computer-uia（.NET 10）',
    dep: '',
    note: 'UIA 助手；运行需 .NET 10 Windows Desktop Runtime',
    src: '开发计划 · README'
  },
  {
    layer: '质量工具链',
    name: 'Vitest + playwright-core + ESLint + Prettier',
    dep: 'vitest',
    note: '覆盖率门槛；E2E 驱动真实应用；lint / format 强制',
    src: 'package.json · README'
  }
]

/* —— 开发环境 —— */
const ENV_ROWS = [
  {
    k: '操作系统',
    v: 'Windows 10+ / Win11（应用 Windows 专属：划词 / PowerShell 工具 / 托盘 / NSIS）',
    src: 'README · CI 注释'
  },
  {
    k: 'Node.js',
    v: 'CI 使用 Node 22；Electron 45 内置 Node 24.22（运行时）',
    src: 'ci.yml · 架构总览'
  },
  { k: '包管理', v: 'npm（本项目不使用 pnpm / yarn）', src: 'package-lock.json · ci.yml' },
  {
    k: '.NET',
    v: '.NET 10 Windows Desktop Runtime——电脑操作（UIA）必需；CI 由 setup-dotnet 10.0.x 安装',
    src: 'README · ci.yml'
  },
  {
    k: 'faiss-node',
    v: '预编译覆盖 napi v6–v8，新 Node 需回退源码编译：CI 安装 OpenBLAS（含 LAPACK）并设 CMAKE_PREFIX_PATH',
    src: 'ci.yml'
  },
  {
    k: 'CI',
    v: 'GitHub Actions · windows-2022 · 超时 60 分钟；lint → coverage → mock e2e；准备 git config 与 symlink 权限',
    src: 'ci.yml · 项目分析'
  },
  {
    k: '发布',
    v: 'release.yml：electron-builder NSIS + GitHub Releases（dist:publish）',
    src: 'release.yml · AGENTS.md'
  }
]

/* —— 构建脚本说明（key 与 package.json scripts 对应） —— */
const SCRIPT_DESC = {
  dev: '开发模式（electron-vite dev）',
  dashboard: '重新生成本看板（scripts/update-dashboard.mjs）',
  clean: '清理 out/ 与 dist-app/（白名单目录）',
  'clean:out': '只清理构建输出 out/',
  'clean:dist': '只清理打包输出 dist-app/',
  build: '清理 out/ 并构建（electron-vite build）',
  start: '预览构建产物（electron-vite preview）',
  dist: '清理 out + dist-app 并打包 NSIS 安装包',
  test: '单元测试（Vitest）',
  'test:coverage': '单测 + 覆盖率门槛（当前口径 1275 / 114 全过）',
  'test:e2e': 'E2E 全量（含真实提供商用例，不进 CI）',
  'test:e2e:mock': 'mock E2E（CI 口径）',
  'test:e2e:mobile': '手机端 E2E',
  lint: 'ESLint：src / electron / tests / e2e',
  format: 'Prettier 校验',
  'dist:publish': '清理、打包并发布 GitHub Release'
}

/* —— 规范约定 —— */
const RULES = [
  {
    t: '构建与打包清理（硬性规则）',
    src: 'AGENTS.md',
    up: '2026-12-08',
    items: [
      '每次构建（electron-vite build）前必须删除 out/；每次打包（electron-builder）前必须删除 dist-app/，不得复用上一次的安装包、latest.yml、*.blockmap 或 win-unpacked/。',
      '禁止手工保留或拼接过期的 latest.yml：其 url/path 必须与本次 GitHub Release 资产名完全一致，残留会导致下载 404 或版本判断错乱。',
      '只清理白名单目录 out、dist-app；禁止删除 build/、assets/、native/、源码、数据库或用户数据；不绕过脚本直接 rm -rf 项目目录。',
      '构建 / 打包前先退出正在运行的 Mini Agent（尤其 dist-app/win-unpacked/ 里的进程），Windows 文件占用会导致失败。',
      '需要保留上一次安装包时，先复制到项目目录之外，不要留在 dist-app/ 参与下一次打包。',
      '打包自检：dist-app/latest.yml 的 url/path 与本次 .exe 文件名一致；win-unpacked/resources/app-update.yml 存在且 provider/owner/repo 正确。'
    ]
  },
  {
    t: '质量基线命令序列',
    src: 'README.md（2026-12-08）',
    up: '2026-12-08',
    items: [
      '每期固定动作：npm run format → npm run lint → npm test → npm run test:e2e:mock → npm run test:e2e:mobile 全绿 + 打包冒烟（开发计划 §4）。',
      'e2e 全量允许「记录在案的环境性既有失败」豁免口径（当前 2 项 UIA 真机用例）。',
      '覆盖率统计范围 electron/**、src/common、src/stores；Vue 组件由 E2E 兜底（设计如此，非欠账）。'
    ]
  },
  {
    t: '数据与接入约定',
    src: 'README.md',
    up: '2026-12-08',
    items: [
      '模型接入：OpenAI 兼容协议，多 Key 故障转移 / 轮询。',
      '数据全本地 SQLite；局域网设备同步（远程访问支持公用网络配置文件，监听仍限局域网网段）；无遥测、无账号。',
      '版号规则：v0.1.0 是首个 Dev 发布基线，Dev 小版本从 0.1.x 递增；此前 1.x 仅作内部迭代历史。'
    ]
  },
  {
    t: '文档数字口径',
    src: 'docs/待办与遗留问题.md #10',
    up: '2026-12-07',
    items: [
      '各方案文档里的「验证结果」是当时的快照，不回填——它们代表那一轮做完了什么。',
      '当前基线以 README.md 与最近一轮记录为准；本看板每张卡片标注数据来源与更新时间。'
    ]
  },
  {
    t: '提交信息风格（观察自 git 历史）',
    src: 'git log（最近 15 条）',
    up: '2026-12-08',
    items: [
      '常见前缀：Agent：/ docs：/ CI：/ 画布：/ UIA：+ 中文摘要；文档类提交以「docs：」开头。',
      '看板数据提交建议：改动文档或待办后，重跑 npm run dashboard 再一并提交，保持看板与仓库同步。'
    ]
  }
]

/* —— 关键决策 —— */
const DECISIONS = [
  {
    id: 'D01',
    t: '三进程收敛主进程',
    body: '渲染层只做 UI；网关、Agent、RAG、系统集成全部在主进程，特权操作集中审计。',
    src: '架构总览 / 框架总览',
    up: '2026-11-22'
  },
  {
    id: 'D02',
    t: 'preload 单入口 + --bridge 最小 API 面',
    body: '沙箱 preload 禁止相对路径 chunk，多入口曾致 window.api 整个消失；按 --bridge=main|quick|ball|capture 暴露各窗所需 API。',
    src: '框架总览「四个窗口，一份桥」',
    up: '2026-11-22'
  },
  {
    id: 'D03',
    t: '零原生模块起步 → 按需引入',
    body: 'node:sqlite + 纯 JS 余弦规避 ABI 风险；随本地嵌入需求引入 faiss-node + onnxruntime-node（BGE 中文，CPU EP）。',
    src: '项目分析 §01 · 开发计划',
    up: '2026-11-25'
  },
  {
    id: 'D04',
    t: '四级权限模型',
    body: 'plan（硬拒绝）/ confirm（逐次确认）/ autonomous（只放行 routine）/ full（旧 full 映射 autonomous）；目录授权内置兜底；审计落 agent_tool_calls + agent_approvals 双表。',
    src: '四级权限模型落地方案 · 开发计划',
    up: '2026-11-27'
  },
  {
    id: 'D05',
    t: '命令沙箱：专用账号 + 域名白名单联网档',
    body: 'Windows 专用账号 + helper + 交换目录 ACL + 账号级防火墙；联网账号唯一出口是本机回环代理（域名白名单 + 随机 token）；沙箱可用时 confirm/autonomous 普通命令免逐次确认（审计 sandbox 列）。MCP 可配 sandbox:true 同管道启动；auto_review 默认关闭。',
    src: '项目沙箱机制引入方案 §十一 · 开发计划',
    up: '2026-12-10'
  },
  {
    id: 'D06',
    t: 'IPC 全 handle + inv 深拷贝',
    body: '渲染层只有 invoke；inv 先深拷贝剥 Vue Proxy，避免结构化克隆静默失败；推送走 notify.broadcast。',
    src: '框架总览「IPC 契约」',
    up: '2026-11-22'
  },
  {
    id: 'D07',
    t: 'Run 状态机只许前进',
    body: '终态不可再转；UPDATE 带 version + status 双条件，并发只成功一次；被拒写 stderr 留痕不静默丢弃。',
    src: '框架总览「数据层」',
    up: '2026-11-22'
  },
  {
    id: 'D08',
    t: '同步：outbox CDC + 冲突副本可见化',
    body: 'v18 起单写租约、幂等、冲突副本与远程 API；冲突原因枚举集中 conflict-reasons.js 经 preload 下发（主进程 CJS / 渲染层 ESM 不共用 src/common）；批量解决不做单事务。',
    src: '开发计划 · 待办 #3',
    up: '2026-12-07'
  },
  {
    id: 'D09',
    t: 'E2E 用 threads 池、单测保留 forks',
    body: 'Windows 上 vitest fork worker 有 IPC 回收竞态（ERR_IPC_CHANNEL_CLOSED），E2E 改 threads 三轮零崩溃；单测因 faiss-node 等原生模块非线程安全不能切 threads。',
    src: '待办 #7（含对照实验数据）',
    up: '2026-12-07'
  },
  {
    id: 'D10',
    t: '画布：WebContentsView 帧 + sandbox iframe 草图',
    body: '主窗沙箱与 webviewTag: false 不变；CanvasOp 经 applyOps 原子应用，撤销/重做成立；帧未选中时用 shield 接点击。',
    src: '架构总览 · Onlook画布引入方案',
    up: '2026-12-07'
  },
  {
    id: 'D11',
    t: '自动更新走 electron-updater + GitHub Releases',
    body: 'latest.yml 的 url/path 必须与本次资产名完全一致；v0.1.3 需手动安装，之后版本可应用内下载重启安装。',
    src: 'AGENTS.md · 自动更新.md',
    up: '2026-12-08'
  },
  {
    id: 'D12',
    t: '密钥三级落盘 + 渲染层只见末四位',
    body: 'safeStorage 异步优先，同步接口回退，最后带标记 base64 明文；三种格式可区分；解密结果必须归一化（Electron 45 包装对象坑）。',
    src: '框架总览「密钥落盘」',
    up: '2026-11-22'
  },
  {
    id: 'D13',
    t: 'Agent 事件不落库',
    body: '事件只留内存，写库会拖慢流式路径；单调 seq + events:since(seq) 增量补拉。',
    src: '框架总览「Agent 运行时」',
    up: '2026-11-22'
  },
  {
    id: 'D14',
    t: '版号策略 v0.1.x',
    body: 'v0.1.0 为首个 Dev 发布基线，此后 0.1.x 递增；1.x 仅内部迭代历史，不再作为发布版号。',
    src: 'README',
    up: '2026-12-08'
  }
]

/* —— 迭代时间线（来源：文档日期 + git 标签/提交） —— */
const TIMELINE = [
  { d: '2026-11-19', t: '立项：工程初始化，M0–M5 拆解（开发计划 v0.1）' },
  { d: '2026-11-20', t: '前端整改 + 项目分析；AgentComposer 交付；两天走完 v0.1→v0.9 九个修订' },
  { d: '2026-11-22', t: '方案四（内置浏览器）实施报告；项目框架总览成稿（427 单测快照）' },
  { d: '2026-11-23', t: '会话管理与任务分派完整方案' },
  { d: '2026-11-24', t: '内置浏览器研发契约；v1.4.0（内部历史版号）' },
  { d: '2026-11-25', t: 'v0.1.0 tag：首个 Dev 发布基线；本地嵌入（ONNX + faiss）落地' },
  { d: '2026-11-26', t: 'v0.1.1 tag；四级权限模型方案' },
  { d: '2026-11-27', t: '四级权限落地 + 实施交接；远程权限与公网开放实施' },
  { d: '2026-11-28', t: '项目沙箱机制引入方案（阶段 0–3）' },
  { d: '2026-11-29', t: 'v0.1.2 tag 发布（GitHub Release 预发布）；完成报告 v0.1.2' },
  { d: '2026-12-03', t: 'Onlook 画布引入方案（D1–D5 决策）' },
  { d: '2026-12-06', t: 'Artifact 草图功能立项（M0–M2）' },
  {
    d: '2026-12-07',
    t: '画布落地 + 冲突可见化；命令策略与审批升级 P1-3/P1-4；质量基线更新（架构总览改版）'
  },
  { d: '2026-12-08', t: '设置页供应商配置重构 + 自动更新发布链路接入（v0.1.3 待发布）' },
  {
    d: '2026-12-10',
    t: '沙箱 E3/E4：域名白名单回环代理 + MCP helper --stdio 同管道 + auto_review；离屏渲染窗口复用；看板补三张模块图'
  }
]

/* —— 建议路线（项目分析 §07，2026-11-20 快照；部分项已落地，以源码为准） —— */
const ROUTE = {
  note: '以下为 2026-11-20 项目分析的建议路线快照。其中「修正文档漂移」「消息删除」已落地（后者自 v0.1.0 起具备 repos + IPC + store 全链路），端到端同步已按 P14 落地手机 UI E2E 等验收；其余条目完成与否以源码与最近记录为准。',
  groups: [
    {
      p: 'P0',
      name: '兑现需求缺口',
      items: [
        '周期自动探测：需求 4.2 要求且 UI 已可配间隔，补主进程定时调度或明确从需求删除',
        '修正文档漂移：README / 需求文档的存储引擎与测试数改为实际口径（✓ 已落地）',
        '消息删除：需求 4.1 列明，补 repos + IPC + store（✓ 已落地，v0.1.0 起）'
      ]
    },
    {
      p: 'P1',
      name: '质量收敛',
      items: [
        '统一 Key 重试为单一调度模块（统一 3 vs 2 次数口径）',
        '清死代码 5 处 + 无用图标；ChatView 重复模板抽 ConversationList；SettingsView 按五分组拆分',
        '四个空转配置（kbTopK 等）补设置 UI 或删字段；chat:export 改异步流写；导入失败加手动重试'
      ]
    },
    {
      p: 'P2',
      name: 'v1.x 扩展',
      items: [
        '流式中断同 Key 重连 + 全 Key 顺序重试',
        'FTS5 会话全文检索 + 会话标签；本地 embedding sidecar（断网 / 隐私场景）',
        '多屏截屏 + OCR 兜底划词；引用跳转定位；端到端同步设计（同步字段已就位）'
      ]
    }
  ]
}

/* —— 风险与阻塞 —— */
const RISKS = [
  {
    name: '当前阻塞',
    level: '无',
    src: 'docs/待办与遗留问题.md（2026-12-07）',
    up: '2026-12-07',
    body: '待办清单中无「正在阻塞交付」级别的条目；新阻塞先登记到该文件，再由本看板同步。'
  },
  {
    name: 'Key 明文暴露面',
    level: '中 · 知情',
    src: '项目分析 §06（2026-11-20 快照）',
    up: '2026-11-20',
    body: 'safeStorage 不可用时降级 base64 落盘（有格式标记）；备份含 Key 时导出明文 JSON（UI 警示）。自用可接受的设计内明文通道。'
  },
  {
    name: '划词改写剪贴板',
    level: '低',
    src: '项目分析 §06（2026-11-20 快照）',
    up: '2026-11-20',
    body: '模拟 Ctrl+C 后 150ms 还原原剪贴板，存在并发竞态窗口；低频操作可接受，窗口期内可提示。'
  },
  {
    name: '主进程阻塞点',
    level: '低-中',
    src: '项目分析 §06（2026-11-20 快照）',
    up: '2026-11-20',
    body: 'chat:export 同步 writeFileSync 大会话导出卡全应用；kb:import / rebuild 为 fire-and-forget，失败仅广播无重试。'
  },
  {
    name: '外部依赖脆弱点',
    level: '低',
    src: '项目分析 §06（2026-11-20 快照）',
    up: '2026-12-10',
    body: 'web_search 依赖供应商 Responses 内置联网搜索（非 Responses 协议不注册该工具）；web_fetch 简化正文抽取；browser_* 仅文本级交互。'
  },
  {
    name: 'Agent 误操作',
    level: '低 · 已缓解',
    src: '项目分析 §06（2026-11-20 快照）',
    up: '2026-11-20',
    body: '授权目录默认为空 + 三级确认 + 破坏性命令正则强制逐次确认 + 全量审计落库 + 60s 超时；纵深防御完整。'
  },
  {
    name: '沙箱已知边界',
    level: '低 · 留痕',
    src: '沙箱方案 §十一 · 开发计划 v0.7',
    up: '2026-12-10',
    body: '域名白名单代理已落地；同盘默认可写、C:\\Windows\\Temp 可写、普通桌面 UAC 未实弹；新防火墙规则与跨账号 stdio 待真机补验（清单见沙箱方案 §11.4）。'
  },
  {
    name: '测试基建',
    level: '低 · 观察',
    src: '待办 #7',
    up: '2026-12-07',
    body: 'vitest 在 Windows 的 worker 回收竞态（上游 tinypool）：单测偶发崩在回收阶段但用例全过，重跑应对；待 vitest 升级后复验。'
  }
]

/* —— 版本记录（标签日期动态取自 git，说明手工维护） —— */
const VERSION_DESC = {
  'v0.1.5': {
    status: '已发布',
    desc: '上下文预算策略化与继续对话、会话草稿与上下文明细、内置浏览器与执行记录分区联动及启动自愈；质量基线 1343 单测 / 124 文件',
    cur: true
  },
  'v0.1.4': {
    status: '已发布',
    desc: '正式版：可从应用内检查、下载并重启安装；供应商配置重构与更新链路接入后的首个可自动更新版本'
  },
  'v0.1.3': {
    status: '已发布',
    desc: '供应商配置重构 + 自动更新发布链路接入；质量基线 1275 单测 / 114 文件；需手动安装，之后版本可应用内更新'
  },
  'v0.1.2': {
    status: '已发布',
    desc: 'Dev 预发布（GitHub Release pre-release，未签名）；沙箱 / 远程对齐 / CPU 档位落地'
  },
  'v0.1.1': { status: '已发布', desc: '四级权限模型阶段' },
  'v0.1.0': { status: '已发布', desc: '首个 Dev 发布基线（版号规则起点）' },
  'v1.4.0': { status: '内部历史', desc: '内部迭代版号；1.x 系列不再作为当前发布版号' }
}

/* —— 维护说明 —— */
const MAINTAIN = {
  how: [
    '手动更新：npm run dashboard（即 node scripts/update-dashboard.mjs）。',
    '动态数据每次运行重新采集：git 最近提交 / 分支状态 / 标签、docs/*.md 清单与修改时间、待办与遗留问题.md 条目解析、开发计划.md 里程碑表、package.json 版本与脚本。',
    '静态内容（项目架构、关键决策、风险、路线、时间线等）维护在本脚本顶部的 CURATED 常量区，改完重跑即可。',
    '建议节奏：每日或每批提交 / 文档 / 待办变化后重跑一次；可挂 Windows 计划任务：schtasks /Create /TN "MiniAgent-看板" /SC DAILY /ST 09:00 /TR "cmd /c cd /d 项目目录 && node scripts/update-dashboard.mjs"。'
  ],
  rules: [
    '每张卡片标注数据来源与更新时间；快照数字不回填，当前基线以 README 为准。',
    '排版分级：28px 页标题 / 22px 区块标题 / 18px 卡片标题 / 16px 小标题 / 15px 正文 / 14px 辅助说明（全页最小 14px）。',
    '生成后自检：导航锚点齐全、文档链接有效、无小于 14px 字号；自检不过脚本以非零码退出。'
  ]
}

/* ================= 渲染 ================= */
const NAV = [
  ['overview', '项目概览'],
  ['arch', '项目架构'],
  ['stack', '技术栈'],
  ['docs', '项目文档'],
  ['env', '开发环境'],
  ['build', '构建与测试'],
  ['rules', '规范约定'],
  ['decisions', '关键决策'],
  ['roadmap', '迭代路线与里程碑'],
  ['todos', '待办清单'],
  ['risks', '风险与阻塞'],
  ['versions', '版本记录'],
  ['commits', '最近提交'],
  ['maintain', '维护说明']
]

const BADGE_CLS = { ok: 'b-ok', warn: 'b-warn', danger: 'b-danger', info: 'b-info', mute: 'b-mute' }
function badge(text, cls) {
  return `<span class="b ${BADGE_CLS[cls] || 'b-mute'}">${esc(text)}</span>`
}
function statusBadge(s) {
  if (s === 'ok') return badge('已完成', 'ok')
  if (s === 'warn') return badge('待处理', 'warn')
  if (s === 'info') return badge('约定', 'info')
  if (s === 'mute') return badge('观察项', 'mute')
  return badge('进行中', 'info')
}
function card(title, body, src, up, wide) {
  return `<div class="card${wide ? ' wide' : ''}"><h3>${title}</h3>${body}
    <div class="meta"><span class="src">来源：${esc(src)}</span><span>·</span><span>更新：${esc(up)}</span></div></div>`
}
function sec(id, no, name, sub, inner) {
  return `<section id="${id}"><h2><span class="no">${no}</span>${name}<span class="sub">${esc(sub)}</span></h2>${inner}</section>`
}
function tbl(headers, rowsHtml) {
  return `<div class="tblwrap"><table class="tbl"><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rowsHtml}</tbody></table></div>`
}

function renderHero(o) {
  const chips = [
    `版本 v${o.version} · Dev 待发布`,
    `里程碑 ${o.doneM}/${o.totalM} 完成`,
    `未完成待办 ${o.openTodos} 项`,
    `观察项 ${o.watchTodos} 项`,
    '当前阻塞：无',
    o.lastCommit ? `最近提交 ${o.lastCommit}` : '',
    '数据来源见各卡片 · 快照数字不回填'
  ].filter(Boolean)
  return `<div class="hero">
    <h1>Mini Agent · 项目概览看板</h1>
    <p class="sub">Windows 桌面个人 AI 助理（自用）：多会话对话 · 多 Key 管理 · 托盘 / 快捷唤起 · 划词 · 截屏问 AI · 本地知识库 RAG · 设计画布与 Artifact 草图 · Agent 工具调用与自动编排 · 手机远程访问与审批。</p>
    <div class="chips">${chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>
    <p class="hero-note">最后更新：${esc(o.genAt)} · 由 <code>scripts/update-dashboard.mjs</code> 生成（npm run dashboard）· 本页融合原「架构总览 / 项目分析-2026-11-20 / 项目框架总览」三份 HTML 文档。</p>
  </div>`
}

function renderOverview(o) {
  const kpis = [
    { k: '当前版本（package.json）', v: 'v' + o.version, s: 'package.json · 生成时读取' },
    { k: '最近发布', v: 'v0.1.5', s: 'git tag · 2026-12-14 · GitHub Release 正式版' },
    {
      k: '里程碑进度',
      v: o.doneM + ' / ' + o.totalM,
      s: 'docs/开发计划.md v0.6 · M0–M5 + Agent 集群'
    },
    { k: 'DB schema', v: 'v24', s: 'docs/开发计划.md v0.6 · 2026-12-07' },
    {
      k: '质量基线',
      v: o.baseline.tests + ' 单测',
      s: o.baseline.files + ' 文件全过 · ' + o.baseline.date
    },
    { k: '待办 / 风险', v: o.openTodos + ' 待办', s: '观察项 ' + o.watchTodos + ' · 当前阻塞 无' }
  ]
  const body = `<div class="kpi">${kpis
    .map(
      (x) =>
        `<div class="kv"><div class="k">${esc(x.k)}</div><div class="v">${esc(x.v)}</div><div class="s">${esc(x.s)}</div></div>`
    )
    .join('')}</div>`
  const pos = card(
    '项目定位',
    `<p>把「问答—查资料—干活」收敛进一个全本地的 Windows 托盘应用：主窗口多会话对话 · 多 Key 管理 · 托盘 / 快捷唤起 · 划词 · 截屏问 AI · 本地知识库（RAG，支持本地离线嵌入）· 内置多标签浏览器与 Agent 接管 · Agent 工具调用、自动编排计划确认、任务依赖图、Worktree 隔离与断点恢复 · 手机远程访问与审批（权限四档对齐）。</p>`,
    'README.md',
    '2026-12-08'
  )
  const stage = card(
    '当前阶段',
    `<p><b>Dev v0.1.5（待发布）</b>：上下文预算策略化与继续对话、会话草稿与上下文明细、内置浏览器与执行记录分区联动及启动自愈已落地；自动更新（electron-updater + GitHub Releases）持续可用——v0.1.3 需手动安装，v0.1.4 起可在应用内检查、下载并重启安装。</p>
     <p>质量基线：${esc(o.baseline.tests)} 单测 / ${esc(o.baseline.files)} 文件全过、mock E2E 覆盖更新入口、lint 0。git 状态：${esc(o.branchNote)}。</p>`,
    'README.md · git status',
    '2026-12-14'
  )
  return sec(
    'overview',
    '01',
    '项目概览',
    '是什么 · 现在到哪了',
    `<div class="grid"><div class="wide">${body}</div>${pos}${stage}</div>`
  )
}

function renderArch() {
  const cards = ARCH.map((a) => {
    let body = a.body
    if (body.includes('{BARS}')) {
      body = body.replace(
        '{BARS}',
        MODULE_BARS.map(
          (b) =>
            `<div class="bar-row"><span class="bar-label">${esc(b.label)}</span><span class="bar-track"><span class="bar-fill ${b.cls}" style="width:${b.pct}%"></span></span><span class="bar-note">${esc(b.note)}</span></div>`
        ).join('')
      )
    }
    return card(esc(a.t), body, a.src, a.up)
  })
  const inner = `<div class="grid">${cards[0]}${cards[1]}${cards
    .slice(2)
    .map((c) => c.replace('class="card"', 'class="card wide"'))
    .join('')}</div>`
  return sec('arch', '02', '项目架构', '融合原架构总览与项目框架总览', inner)
}

function renderStack(pkg) {
  const dv = (dep) => {
    if (!dep || !pkg) return ''
    const v = pkg.dependencies?.[dep] || pkg.devDependencies?.[dep] || ''
    return v ? 'package.json: ' + dep + '@' + v.replace(/^[\^~]/, '') : ''
  }
  const rows = STACK.map(
    (r) =>
      `<tr><td><b>${esc(r.layer)}</b></td><td>${esc(r.name)}${dv(r.dep) ? `<br><span class="mut">${esc(dv(r.dep))}</span>` : ''}</td><td>${esc(r.note)}</td><td>${esc(r.src)}</td></tr>`
  ).join('')
  const body =
    tbl(['层级', '选型', '说明', '来源'], rows) +
    `<p class="mut" style="margin-top:8px">版本区间以 package.json 为准（生成时读取）；DB schema v24 来自开发计划 v0.6（2026-12-07）。</p>`
  return sec(
    'stack',
    '03',
    '技术栈',
    '运行时 · 数据 · 工具链',
    card('选型清单', body, 'package.json · README · 开发计划', '2026-12-08', true).replace(
      '<h3>选型清单</h3>',
      ''
    )
  )
}

function renderDocs(o) {
  const rows = o.docs.files
    .map(
      (f) =>
        `<tr><td><a href="./${esc(f.name)}">${esc(f.title)}</a><br><span class="mut">${esc(f.name)}</span></td><td>${esc(f.desc || '—')}</td><td>${esc(f.mtime)}</td></tr>`
    )
    .join('')
  const body =
    `<p>共 ${o.docs.files.length} 篇 Markdown 文档、${o.docs.dirs.length} 个子目录（${esc(o.docs.dirs.join('、') || '无')}）。根目录另有 <code>README.md</code>（项目自述与文档索引）与 <code>AGENTS.md</code>（Agent 协作约定）。</p>` +
    tbl(['文档', '内容', '更新时间'], rows) +
    `<p class="mut" style="margin-top:8px">原「架构总览.html」「项目分析-2026-11-20.html」「项目框架总览.html」三份 HTML 已于 2026-12-09 融合进本看板并移除，融合记录见 02 项目架构、07 规范约定、08 关键决策、11 风险与阻塞。</p>`
  return sec(
    'docs',
    '04',
    '项目文档入口',
    'docs/ 目录自动扫描',
    card(
      '文档索引（按更新时间排序）',
      body,
      'docs/ 目录 · README 文档索引',
      '生成时扫描',
      true
    ).replace('<h3>文档索引（按更新时间排序）</h3>', '')
  )
}

function renderEnv(o) {
  const rows = ENV_ROWS.map(
    (r) => `<tr><td><b>${esc(r.k)}</b></td><td>${esc(r.v)}</td><td>${esc(r.src)}</td></tr>`
  ).join('')
  const body =
    tbl(['项', '说明', '来源'], rows) +
    `<p class="mut" style="margin-top:8px">本机（生成看板的环境）：Node ${esc(o.nodeVersion)} · 生成时间 ${esc(o.genAt)}。本地开发常用命令：<code>npm run dev</code>。</p>`
  return sec(
    'env',
    '05',
    '开发环境',
    '跑起来需要什么',
    card('环境清单', body, 'README · ci.yml · release.yml', '2026-12-08', true).replace(
      '<h3>环境清单</h3>',
      ''
    )
  )
}

function renderBuild(o) {
  const scripts = o.pkg?.scripts || {}
  const rows = Object.keys(scripts)
    .map(
      (k) =>
        `<tr><td><code>npm run ${esc(k)}</code></td><td>${esc(SCRIPT_DESC[k] || '')}</td><td><code>${esc(scripts[k])}</code></td></tr>`
    )
    .join('')
  const buildCard = card(
    '构建 / 打包 / 测试命令',
    tbl(['命令', '说明', '实际执行'], rows) +
      `<p class="mut" style="margin-top:8px">npm run build 已内置 clean:out；npm run dist / dist:publish 已内置 clean（out + dist-app）。清理硬性规则见 07 规范约定。</p>`,
    'package.json（生成时读取）· AGENTS.md',
    '2026-12-08',
    true
  ).replace('<h3>构建 / 打包 / 测试命令</h3>', '')
  const rule = RULES[1]
  const qaCard = card(
    esc(rule.t),
    `<ul>${rule.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`,
    rule.src,
    rule.up
  )
  const checkCard = card(
    '打包自检要点',
    `<ul>
      <li>out/ 只包含本次构建产物；dist-app/ 只包含本次安装包、blockmap、latest.yml、builder-debug.yml 与 win-unpacked/。</li>
      <li>dist-app/latest.yml 的 url/path 与本次 .exe 文件名完全一致。</li>
      <li>dist-app/win-unpacked/resources/app-update.yml 存在，且 provider / owner / repo 正确。</li>
    </ul>`,
    'AGENTS.md',
    '2026-12-08'
  )
  return sec(
    'build',
    '06',
    '构建与测试',
    '命令与自检',
    `<div class="grid">${buildCard}${qaCard}${checkCard}</div>`
  )
}

function renderRules() {
  const groups = [RULES[0], RULES[2], RULES[3], RULES[4]]
    .map((r) =>
      card(esc(r.t), `<ul>${r.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`, r.src, r.up)
    )
    .join('')
  return sec('rules', '07', '规范约定', '必须遵守的项目约定', `<div class="grid">${groups}</div>`)
}

function renderDecisions() {
  const rows = DECISIONS.map(
    (d) =>
      `<tr><td><b>${esc(d.id)}</b></td><td>${esc(d.t)}</td><td>${esc(d.body)}</td><td>${esc(d.src)}<br><span class="mut">更新 ${esc(d.up)}</span></td></tr>`
  ).join('')
  const body =
    `<p>从三份 HTML 文档与方案记录中提炼的关键决策；完整背景见来源文档。三份 HTML 的设计判断（分层干净、纯函数化、纵深防御）已并入 D01–D03、D12。</p>` +
    tbl(['编号', '决策', '要点', '来源 · 更新'], rows)
  return sec(
    'decisions',
    '08',
    '关键决策',
    '为什么是现在这个样子',
    card('决策记录', body, '架构 / 框架总览 · 各方案文档', '2026-12-08', true).replace(
      '<h3>决策记录</h3>',
      ''
    )
  )
}

function renderRoadmap(o) {
  const mRows = o.milestones
    .map((m) => {
      const cls = m.status.includes('已完成') ? 'ok' : 'warn'
      return `<tr><td><b>${esc(m.name)}</b></td><td>${esc(m.content)}</td><td>${statusBadge(cls)}</td><td>${esc(m.accept)}</td></tr>`
    })
    .join('')
  const mCard = card(
    '里程碑总览（动态解析开发计划 §1）',
    tbl(['里程碑', '内容', '状态', '验收标准（自用口径）'], mRows),
    'docs/开发计划.md v0.6（生成时解析）',
    '2026-12-07',
    true
  ).replace('<h3>里程碑总览（动态解析开发计划 §1）</h3>', '')
  const tlCard = card(
    '迭代时间线',
    `<ul class="tl">${TIMELINE.map((x) => `<li><span class="d">${esc(x.d)}</span>${esc(x.t)}</li>`).join('')}</ul>`,
    '文档日期 · git tag / git log',
    '2026-12-08'
  )
  const routeCards = ROUTE.groups
    .map((g) => {
      const cls = g.p === 'P0' ? 'danger' : g.p === 'P1' ? 'warn' : 'mute'
      return card(
        `${badge(g.p, cls)} ${esc(g.name)}`,
        `<ul>${g.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`,
        'docs/项目分析-2026-11-20.html §07（快照）',
        '2026-11-20'
      )
    })
    .join('')
  const routeCard = card(
    '建议路线（2026-11-20 快照）',
    `<p>${esc(ROUTE.note)}</p>`,
    'docs/项目分析-2026-11-20.html §07',
    '2026-11-20',
    true
  )
  const inner = `<div class="grid">${mCard}${tlCard}${routeCard}<div class="wide"><div class="grid">${routeCards}</div></div></div>`
  return sec('roadmap', '09', '迭代路线与里程碑', '走过了什么 · 接下来做什么', inner)
}

function renderTodos(o) {
  const prioCls = (p) => (p === '高' ? 'danger' : p === '中' ? 'warn' : 'mute')
  const stLabel = { open: '待处理', watch: '观察项', note: '约定', done: '已完成' }
  const stCls = { open: 'b-warn', watch: 'b-mute', note: 'b-info', done: 'b-ok' }
  const active = o.todos.filter((t) => t.status !== 'done')
  const done = o.todos.filter((t) => t.status === 'done')
  const aRows = active
    .map(
      (t) =>
        `<tr><td><b>${esc(t.no)}</b></td><td><span class="b ${stCls[t.status] || 'b-mute'}">${esc(stLabel[t.status] || t.status)}</span> ${esc(t.title)}<br><span class="mut">${esc(t.note || '')}</span></td><td>${badge(t.priority, prioCls(t.priority))}</td><td>${esc(t.owner)}</td><td>${esc(t.group)}</td><td>${esc(t.date || '—')}</td><td>${esc(t.source)}</td></tr>`
    )
    .join('')
  const dRows = done
    .map(
      (t) =>
        `<tr><td><b>${esc(t.no)}</b></td><td>${esc(t.title)}</td><td>${esc(t.note || '已完成')}</td><td>${esc(t.group)} ${esc(t.date || '')}</td></tr>`
    )
    .join('')
  const body =
    `<p>待办的单一登记处在 <code>docs/待办与遗留问题.md</code>：每条含「是什么 / 为什么没做 / 影响面 / 建议做法」；完成时移入对应方案文档的实施记录并在原文件标注「已完成」。本节由脚本解析该文件，并汇总开发计划与沙箱方案的遗留项。</p>` +
    `<h4>未完成（${active.length} 项：待处理 ${o.openTodos} · 观察项 ${o.watchTodos} · 约定 ${active.length - o.openTodos - o.watchTodos}）</h4>` +
    tbl(['编号', '事项 / 状态', '优先级', '负责人', '分组', '更新', '来源'], aRows) +
    `<h4 style="margin-top:14px">已完成（${done.length} 项，留档节选）</h4>` +
    tbl(['编号', '事项', '完成说明', '分组 / 日期'], dRows)
  return sec(
    'todos',
    '10',
    '待办清单',
    `待处理 ${o.openTodos} · 观察项 ${o.watchTodos} · 约定 ${active.length - o.openTodos - o.watchTodos}`,
    card(
      '待办与遗留问题',
      body,
      'docs/待办与遗留问题.md（解析）· docs/开发计划.md · 沙箱方案',
      o.todosMtime,
      true
    ).replace('<h3>待办与遗留问题</h3>', '')
  )
}

function renderRisks() {
  const rows = RISKS.map(
    (r) =>
      `<tr><td><b>${esc(r.name)}</b></td><td>${esc(r.level)}</td><td>${esc(r.body)}</td><td>${esc(r.src)}<br><span class="mut">更新 ${esc(r.up)}</span></td></tr>`
  ).join('')
  const body =
    `<p>风险多为「自用可接受」级别并已标注缓解现状；安全设计（分级确认 / 授权白名单 / DPAPI / 最小 API 面）是本项目最强项。当前无阻塞交付的条目。</p>` +
    tbl(['风险 / 边界', '级别', '评估与缓解现状', '来源 · 更新'], rows)
  return sec(
    'risks',
    '11',
    '风险与阻塞',
    '当前阻塞：无',
    card('风险登记', body, '项目分析 §06 · 开发计划 v0.6 · 待办 #7', '2026-12-07', true).replace(
      '<h3>风险登记</h3>',
      ''
    )
  )
}

function renderVersions(o) {
  const cur = VERSION_DESC['v0.1.5']
  const rows = [
    `<tr><td><b>v0.1.5</b> ${badge('package.json 当前版本', 'info')}</td><td>2026-12-14</td><td>${badge(cur.status, 'ok')}</td><td>${esc(cur.desc)}</td><td>package.json · README</td></tr>`
  ]
  for (const t of o.tags) {
    if (t.tag === 'v' + o.version) continue
    const d = VERSION_DESC[t.tag]
    if (!d) continue
    const cls = d.status === '已发布' ? 'b-ok' : 'b-mute'
    rows.push(
      `<tr><td><b>${esc(t.tag)}</b></td><td>${esc(t.date)}</td><td><span class="b ${cls}">${esc(d.status)}</span></td><td>${esc(d.desc)}</td><td>git tag · README</td></tr>`
    )
  }
  rows.push(
    `<tr><td><b>1.x 系列</b></td><td>2026-11-19 – 11-24</td><td><span class="b b-mute">内部历史</span></td><td>立项至 v1.4.0 的内部迭代版号，仅作历史，不再作为当前发布版号</td><td>README 版号规则 · 完成报告</td></tr>`
  )
  const body = tbl(['版本', '日期', '状态', '说明', '来源'], rows.join(''))
  return sec(
    'versions',
    '12',
    '版本记录',
    `当前 v${o.version}`,
    card('发布历史', body, 'git tag · package.json · README', '2026-12-08', true).replace(
      '<h3>发布历史</h3>',
      ''
    )
  )
}

function renderCommits(o) {
  const rows = o.commits
    .map(
      (c) =>
        `<tr><td><code>${esc(c.hash)}</code></td><td>${esc(c.date)}</td><td>${esc(c.author)}</td><td>${esc(c.subject)}</td></tr>`
    )
    .join('')
  const body =
    `<p><span class="b b-info">分支状态</span> ${esc(o.branchNote)}</p>` +
    tbl(['哈希', '时间', '作者', '说明'], rows)
  return sec(
    'commits',
    '13',
    '最近提交',
    '动态取自 git log',
    card(
      '提交记录',
      body,
      'git log -12 · git status -sb（生成时读取）',
      o.lastCommit ? o.lastCommit.slice(0, 10) : '生成时读取',
      true
    ).replace('<h3>提交记录</h3>', '')
  )
}

function renderMaintain(o) {
  const howCard = card(
    '维护方式',
    `<ul>${MAINTAIN.how.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`,
    'scripts/update-dashboard.mjs',
    o.genAt.slice(0, 10)
  )
  const ruleCard = card(
    '数据口径与排版',
    `<ul>${MAINTAIN.rules.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`,
    'AGENTS.md · 待办 #10',
    '2026-12-09'
  )
  return sec(
    'maintain',
    '14',
    '维护说明',
    '看板如何持续更新',
    `<div class="grid">${howCard}${ruleCard}</div>`
  )
}

/* ================= 页面骨架 ================= */
const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#f4f6fa;--ink:#1e293b;--muted:#5b6b7f;--line:#e3e9f1;--brand:#2563eb;--brand-weak:#eef4ff;
--ok:#15803d;--ok-bg:#e8f6ee;--warn:#b45309;--warn-bg:#fdf3e3;--danger:#b91c1c;--danger-bg:#fdeaea;
--neutral:#475569;--neutral-bg:#eef2f6;--code-bg:#f1f5f9}
html{scroll-behavior:smooth;scroll-padding-top:24px}
body{background:var(--bg);color:var(--ink);font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif;font-size:15px;line-height:1.75}
a{color:var(--brand);text-decoration:none}
a:hover{text-decoration:underline}
code{font-size:14px;font-family:Consolas,"JetBrains Mono",monospace;background:var(--code-bg);padding:1px 6px;border-radius:6px;word-break:break-all}
.sidebar{position:fixed;top:0;left:0;bottom:0;width:230px;background:#fff;border-right:1px solid var(--line);padding:20px 14px;overflow:auto;z-index:20}
.side-brand{font-size:16px;font-weight:700;padding:0 10px}
.side-sub{font-size:14px;color:var(--muted);padding:0 10px;margin-top:2px}
.nav{margin-top:16px;display:flex;flex-direction:column;gap:2px}
.nav a{font-size:15px;color:var(--ink);padding:7px 10px;border-radius:8px}
.nav a:hover{background:var(--neutral-bg);text-decoration:none}
.nav a.on{background:var(--brand-weak);color:var(--brand);font-weight:600}
.main{margin-left:230px;padding:28px 34px 70px;max-width:1180px}
.hero{background:linear-gradient(135deg,#ffffff,#eef4ff);border:1px solid var(--line);border-radius:14px;padding:26px 30px;margin-bottom:28px}
.hero h1{font-size:28px;line-height:1.4}
.hero .sub{font-size:16px;color:var(--muted);margin-top:8px;max-width:70em}
.chips{margin-top:14px;display:flex;flex-wrap:wrap;gap:8px}
.chip{font-size:14px;background:#fff;border:1px solid var(--line);border-radius:999px;padding:2px 12px;color:var(--ink)}
.hero-note{margin-top:14px;font-size:14px;color:var(--muted)}
.sec{margin-bottom:36px}
.sec>h2{font-size:22px;line-height:1.5;padding-bottom:8px;border-bottom:2px solid var(--line);margin-bottom:16px;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.sec>h2 .no{font-size:14px;color:var(--brand);font-weight:700}
.sec>h2 .sub{font-size:14px;color:var(--muted);font-weight:400;margin-left:auto}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.grid .wide{grid-column:1/-1}
.card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:18px 20px;box-shadow:0 1px 2px rgba(15,23,42,.04);display:flex;flex-direction:column}
.card h3{font-size:18px;margin-bottom:10px}
.card h4{font-size:16px;margin:12px 0 6px}
.card p{font-size:15px;margin:6px 0}
.card ul{padding-left:20px;margin:6px 0}
.card li{font-size:15px;margin:4px 0}
.meta{padding-top:10px;border-top:1px dashed var(--line);font-size:14px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:12px}
.b{font-size:14px;padding:1px 10px;border-radius:999px;border:1px solid;display:inline-block;line-height:1.7;white-space:nowrap}
.b-ok{color:var(--ok);background:var(--ok-bg);border-color:#bbe3cb}
.b-warn{color:var(--warn);background:var(--warn-bg);border-color:#f3ddb5}
.b-danger{color:var(--danger);background:var(--danger-bg);border-color:#f2c4c4}
.b-info{color:var(--brand);background:var(--brand-weak);border-color:#ccd9f7}
.b-mute{color:var(--neutral);background:var(--neutral-bg);border-color:#d6dee8}
.tblwrap{overflow-x:auto;border:1px solid var(--line);border-radius:10px;background:#fff}
table.tbl{width:100%;border-collapse:collapse;min-width:560px}
.tbl th{font-size:14px;text-align:left;background:#f8fafc;padding:9px 12px;border-bottom:1px solid var(--line);white-space:nowrap;color:var(--neutral)}
.tbl td{font-size:14px;padding:9px 12px;border-bottom:1px solid #eef2f7;vertical-align:top}
.tbl tr:last-child td{border-bottom:none}
.mut{font-size:14px;color:var(--muted)}
.tl{list-style:none;position:relative;padding-left:24px}
.tl::before{content:"";position:absolute;left:8px;top:8px;bottom:8px;width:2px;background:var(--line)}
.tl li{position:relative;font-size:15px;padding:5px 0}
.tl li::before{content:"";position:absolute;left:-21px;top:15px;width:10px;height:10px;border-radius:50%;background:var(--brand);border:2px solid #fff;box-shadow:0 0 0 1px var(--line)}
.tl .d{font-size:14px;color:var(--brand);font-weight:600;margin-right:8px}
.bar-row{display:flex;align-items:center;gap:10px;margin:8px 0;flex-wrap:wrap}
.bar-label{font-size:14px;width:150px;flex:none}
.bar-track{flex:1;min-width:120px;height:16px;background:#eef2f7;border-radius:8px;overflow:hidden}
.bar-fill{display:block;height:100%;border-radius:8px}
.bar-main{background:#2563eb}.bar-render{background:#0ea5a4}.bar-agent{background:#f59e0b}.bar-store{background:#8b5cf6}
.bar-note{font-size:14px;color:var(--muted)}
.diagram{display:block;width:100%;height:auto;margin:12px 0;background:#fbfdff;border:1px solid var(--line);border-radius:10px}
.kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.kpi .kv{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.kpi .kv .k{font-size:14px;color:var(--muted)}
.kpi .kv .v{font-size:22px;font-weight:700;margin-top:2px}
.kpi .kv .s{font-size:14px;color:var(--muted);margin-top:2px}
.totop{position:fixed;right:24px;bottom:24px;background:#fff;border:1px solid var(--line);border-radius:999px;padding:8px 16px;font-size:14px;color:var(--ink);box-shadow:0 2px 8px rgba(15,23,42,.08);cursor:pointer;z-index:30}
.totop:hover{color:var(--brand)}
footer{font-size:14px;color:var(--muted);border-top:1px solid var(--line);padding-top:14px}
@media (max-width:1080px){.grid{grid-template-columns:1fr}}
@media (max-width:960px){
.sidebar{position:static;width:auto;border-right:none;border-bottom:1px solid var(--line)}
.nav{flex-direction:row;flex-wrap:wrap}
.main{margin-left:0;padding:22px 16px 60px}
.hero{padding:20px}
}`

const PAGE_JS = `
(function(){
  var links=[].slice.call(document.querySelectorAll('.nav a'));
  var secs=[].slice.call(document.querySelectorAll('section[id]'));
  var top=document.getElementById('totop');
  function onScroll(){
    var y=window.scrollY+130, cur=secs.length?secs[0].id:'';
    secs.forEach(function(s){ if(s.offsetTop<=y) cur=s.id; });
    links.forEach(function(a){ a.classList.toggle('on', a.getAttribute('href')==='#'+cur); });
  }
  window.addEventListener('scroll', onScroll, {passive:true});
  if(top) top.addEventListener('click', function(){ window.scrollTo({top:0,behavior:'smooth'}); });
  onScroll();
})();`

function buildHtml(o) {
  const navHtml = NAV.map(([id, label]) => `<a href="#${id}">${esc(label)}</a>`).join('')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mini Agent · 项目概览看板</title>
<!-- 由 scripts/update-dashboard.mjs 生成于 ${o.genAt}；请勿手改，运行 npm run dashboard 重新生成 -->
<style>${CSS}</style>
</head>
<body>
<nav class="sidebar">
  <div class="side-brand">Mini Agent</div>
  <div class="side-sub">项目概览看板</div>
  <div class="nav">${navHtml}</div>
</nav>
<div class="main">
  ${renderHero(o)}
  ${renderOverview(o)}
  ${renderArch()}
  ${renderStack(o.pkg)}
  ${renderDocs(o)}
  ${renderEnv(o)}
  ${renderBuild(o)}
  ${renderRules()}
  ${renderDecisions()}
  ${renderRoadmap(o)}
  ${renderTodos(o)}
  ${renderRisks()}
  ${renderVersions(o)}
  ${renderCommits(o)}
  ${renderMaintain(o)}
  <footer>Mini Agent 项目概览看板 · 生成于 ${o.genAt} · 全页最小字号 14px · 更新方式见「14 维护说明」。</footer>
</div>
<button class="totop" id="totop">回到顶部</button>
<script>${PAGE_JS}</script>
</body>
</html>`
}

/* ================= 主流程 ================= */
function collectBaseline() {
  try {
    const t = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
    const m = t.match(/(\d+)\s*单测\s*\/\s*(\d+)\s*文件/)
    if (m) return { tests: m[1], files: m[2], date: 'README（生成时读取）' }
  } catch {}
  return { tests: '1275', files: '114', date: 'README 2026-12-08（缓存）' }
}

function branchNote(b) {
  if (!b) return 'git 不可用，分支状态未知'
  let txt = `${b.head} → ${b.upstream}`
  const ahead = b.note.match(/ahead (\d+)/)
  const behind = b.note.match(/behind (\d+)/)
  if (ahead) txt += `，领先 ${ahead[1]} 个提交（待推送）`
  if (behind) txt += `，落后 ${behind[1]} 个提交`
  return txt
}

function main() {
  const pkg = collectPkg()
  const commits = collectCommits(12)
  const branch = collectBranch()
  const tags = collectTags()
  const docs = collectDocs()
  const fileTodos = collectFileTodos()
  const todos = fileTodos.concat(EXTRA_TODOS)
  const milestones = collectMilestones()
  const genAt = nowStamp()
  let todosMtime = '—'
  try {
    todosMtime = fmtDate(fs.statSync(path.join(ROOT, 'docs', '待办与遗留问题.md')).mtime)
  } catch {}

  if (!fileTodos.length)
    throw new Error('待办解析结果为空：请确认 docs/待办与遗留问题.md 存在且格式未变')
  if (!milestones.length)
    throw new Error('里程碑解析结果为空：请确认 docs/开发计划.md §1 表格格式未变')

  const openTodos = todos.filter((t) => t.status === 'open').length
  const watchTodos = todos.filter((t) => t.status === 'watch').length
  const doneM = milestones.filter((m) => m.status.includes('已完成')).length

  const o = {
    pkg,
    commits,
    tags: tags.filter((t) => VERSION_DESC[t.tag]),
    docs,
    todos,
    todosMtime,
    milestones,
    genAt,
    version: (pkg && pkg.version) || '0.1.3',
    baseline: collectBaseline(),
    openTodos,
    watchTodos,
    doneM,
    totalM: milestones.length,
    lastCommit: commits.length ? commits[0].date : '',
    branchNote: branchNote(branch),
    nodeVersion: process.version
  }

  const html = buildHtml(o)

  /* 自检：锚点 / 链接 / 最小字号 */
  for (const [id] of NAV) {
    if (!html.includes(`id="${id}"`)) throw new Error('缺少导航锚点: ' + id)
    if (!html.includes(`href="#${id}"`)) throw new Error('缺少导航链接: ' + id)
  }
  for (const f of docs.files) {
    if (!fs.existsSync(path.join(ROOT, 'docs', f.name))) throw new Error('文档链接失效: ' + f.name)
  }
  const sizes = [...html.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => parseFloat(m[1]))
  const min = sizes.length ? Math.min(...sizes) : 16
  if (min < 14) throw new Error('存在小于 14px 的字号: ' + min + 'px')

  fs.writeFileSync(OUT, html, 'utf8')
  console.log('[dashboard] 已生成 docs/项目概览看板.html @ ' + genAt)
  console.log(
    `[dashboard] 提交 ${commits.length} 条 · 未完成待办 ${openTodos} + 观察 ${watchTodos} · 文档 ${docs.files.length} 篇 · 里程碑 ${doneM}/${milestones.length} · 最小字号 ${min}px`
  )
}

main()
