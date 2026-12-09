import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { defineTools, htmlToText, imageToolResult } from '../../electron/main/agent/tools'

let dir
let ctx
let map

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-tools-'))
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.txt'), '文件内容ABC')
  fs.writeFileSync(path.join(dir, 'sub', 'deep-target-xyz.log'), 'log')
  ctx = {
    cluster: true,
    authorizedDirs: [dir],
    workingDir: dir,
    clipboard: {
      _t: '',
      readText() {
        return this._t
      },
      writeText(t) {
        this._t = t
      }
    },
    shell: {
      opened: [],
      async openExternal(u) {
        this.opened.push(u)
      }
    },
    todo: { seq: 0, items: [] },
    memoryPath: path.join(dir, 'agent-memory.md'),
    spawnAgent: async ({ goal }) => '子Agent结论:' + goal,
    browserFactory: null, // 浏览器用例单独构造 ctx
    mcpServers: {
      good: { command: 'node', args: ['-e', 'process.exit(0)'] },
      dead: { command: 'definitely-not-exist-cmd-xyz', args: [] }
    },
    webSearch: async ({ query }) => `联网搜索结果：${query}`,
    searchWorkspaceIndex: async (query, options) => ({
      kbId: 'kb-project',
      blocks: [{ n: 1, title: 'src/app.ts', text: query, score: 0.9 }],
      refs: [],
      warning: null,
      options
    }),
    // 会话管理：这里用最小替身，验证工具层的参数归一与委派，真实行为由 agent-sessions 覆盖
    createSession: async ({ title, goal }) => ({
      id: 'c-new',
      title: title || goal,
      parentId: 'c-parent',
      origin: 'agent'
    }),
    sendToSession: async ({ conversationId, content, mode }) => ({
      conversationId,
      mode,
      msg: content
    }),
    getSessionStatus: ({ conversationId }) => ({ conversationId, status: 'done' }),
    waitForSession: async ({ conversationId }) => ({
      conversationId,
      status: 'done',
      timedOut: false
    }),
    getSessionResult: ({ conversationId }) => ({ conversationId, content: '结果正文' }),
    listSessions: () => [{ conversationId: 'c1', status: 'running' }]
  }
  map = Object.fromEntries(defineTools(ctx).map((t) => [t.name, t]))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('workspace index tool', () => {
  it('按需检索项目索引并限制返回条数', async () => {
    expect(map.search_workspace_index.risk).toBe('readonly')
    const result = JSON.parse(
      await map.search_workspace_index.handler({ query: '登录流程', k: 100 })
    )
    expect(result.blocks[0]).toMatchObject({ title: 'src/app.ts', text: '登录流程' })
    expect(result.options.k).toBe(10)
    await expect(map.search_workspace_index.handler({ query: '' })).rejects.toThrow('不能为空')
  })
})

describe('file tools honor the authorized-directory guard', () => {
  it('list_dir / read_file / write_file happy path', async () => {
    const listed = await map.list_dir.handler({ path: dir })
    expect(listed).toContain('[文件] a.txt')
    expect(listed).toContain('[目录] sub')
    expect(await map.read_file.handler({ path: path.join(dir, 'a.txt') })).toBe('文件内容ABC')
    const nested = path.join(dir, 'sub2', 'out.md')
    const r = await map.write_file.handler({ path: nested, content: '写入内容' })
    expect(r).toContain('已写入 4 字符')
    expect(fs.readFileSync(nested, 'utf8')).toBe('写入内容')
  })

  it('list_dir supports recursive listing with relative paths', async () => {
    fs.mkdirSync(path.join(dir, 'deep', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'deep', 'nested', 'x.txt'), 'x')
    const result = await map.list_dir.handler({ path: dir, recursive: true, maxDepth: 3 })
    expect(result).toContain('[目录] ' + path.join('deep'))
    expect(result).toContain('[文件] ' + path.join('deep', 'nested', 'x.txt'))
    fs.rmSync(path.join(dir, 'deep'), { recursive: true, force: true })
  })

  it('recursive list_dir works when the authorized root is a link/alias', async () => {
    const rootLink = path.join(os.tmpdir(), `miniagent-list-link-${process.pid}-${Date.now()}`)
    fs.symlinkSync(dir, rootLink, process.platform === 'win32' ? 'junction' : 'dir')
    fs.mkdirSync(path.join(dir, 'link-deep', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'link-deep', 'nested', 'y.txt'), 'y')
    const linked = Object.fromEntries(
      defineTools({ ...ctx, authorizedDirs: [rootLink] }).map((t) => [t.name, t])
    )
    try {
      const result = await linked.list_dir.handler({ path: rootLink, recursive: true, maxDepth: 3 })
      expect(result).toContain('[目录] ' + path.join('link-deep'))
      expect(result).toContain('[文件] ' + path.join('link-deep', 'nested', 'y.txt'))
    } finally {
      fs.rmSync(rootLink, { force: true })
      fs.rmSync(path.join(dir, 'link-deep'), { recursive: true, force: true })
    }
  })

  it('read_file supports offset/limit with line numbers', async () => {
    const file = path.join(dir, 'lines.txt')
    fs.writeFileSync(file, 'l1\nl2\nl3\nl4')
    const result = await map.read_file.handler({ path: file, offset: 2, limit: 2 })
    expect(result).toBe('2|l2\n3|l3')
    expect(await map.read_file.handler({ path: file, offset: 99 })).toContain('没有内容')
  })

  it('rejects paths outside authorized dirs', async () => {
    await expect(map.read_file.handler({ path: 'C:\\Windows\\win.ini' })).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED'
    })
    await expect(
      map.write_file.handler({ path: path.join(os.tmpdir(), 'outside-x.txt'), content: 'x' })
    ).rejects.toThrow(/授权目录/)
  })

  it('search_files finds matches under the root', async () => {
    const r = await map.search_files.handler({ dir, pattern: 'xyz' })
    expect(r).toContain('deep-target-xyz.log')
  })

  it('grep_files skips file symlinks that escape the authorized root', async () => {
    const outside = path.join(
      os.tmpdir(),
      `miniagent-grep-outside-${process.pid}-${Date.now()}.txt`
    )
    const link = path.join(dir, 'escaped-link.txt')
    fs.writeFileSync(outside, 'OUTSIDE_SECRET_MARKER')
    fs.symlinkSync(outside, link)
    try {
      const result = await map.grep_files.handler({ dir, pattern: 'OUTSIDE_SECRET_MARKER' })
      expect(result).not.toContain('OUTSIDE_SECRET_MARKER')
      expect(result).not.toContain('escaped-link.txt')
    } finally {
      fs.rmSync(link, { force: true })
      fs.rmSync(outside, { force: true })
    }
  })

  it('read_file refuses oversized files', async () => {
    const big = path.join(dir, 'big.bin')
    fs.writeFileSync(big, Buffer.alloc(3 * 1024 * 1024, 1))
    expect(await map.read_file.handler({ path: big })).toContain('过大')
    fs.rmSync(big, { force: true })
  })

  it('keeps concurrent file operations independent and supports a symlinked root', async () => {
    const rootLink = path.join(os.tmpdir(), `miniagent-root-link-${process.pid}-${Date.now()}`)
    fs.symlinkSync(dir, rootLink, process.platform === 'win32' ? 'junction' : 'dir')
    const linked = Object.fromEntries(
      defineTools({ ...ctx, authorizedDirs: [rootLink] }).map((t) => [t.name, t])
    )
    try {
      expect(await linked.read_file.handler({ path: path.join(rootLink, 'a.txt') })).toBe(
        '文件内容ABC'
      )
      const targets = ['concurrent-a.txt', 'concurrent-b.txt'].map((name) =>
        path.join(rootLink, name)
      )
      await Promise.all(
        targets.map((target, i) => linked.write_file.handler({ path: target, content: `v${i}` }))
      )
      expect(
        await Promise.all(targets.map((target) => linked.read_file.handler({ path: target })))
      ).toEqual(['v0', 'v1'])
    } finally {
      fs.rmSync(rootLink, { force: true })
    }
  })

  it('does not expose an outside file when a link is swapped during grep traversal', async () => {
    const outside = path.join(os.tmpdir(), `miniagent-grep-swap-${process.pid}-${Date.now()}.txt`)
    const inside = path.join(dir, 'swap-target.txt')
    fs.writeFileSync(outside, 'SWAP_SECRET_MARKER')
    fs.writeFileSync(inside, 'inside')
    const originalReaddir = fs.readdirSync
    let swapped = false
    // 与 guard.test.js 同理：按真实路径身份比较，兼容 CI 上 \\?\ 前缀/短名形态的 TEMP 路径
    const sameRealPath = (a, b) => {
      const strip = (x) =>
        path
          .resolve(x)
          .replace(/^\\\\\?\\/, '')
          .toLowerCase()
      if (strip(a) === strip(b)) return true
      try {
        return strip(fs.realpathSync.native(a)) === strip(fs.realpathSync.native(b))
      } catch {
        return false
      }
    }
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation((p, ...args) => {
      const entries = originalReaddir(p, ...args)
      if (!swapped && sameRealPath(p, dir)) {
        swapped = true
        fs.rmSync(inside)
        fs.symlinkSync(outside, inside)
      }
      return entries
    })
    try {
      const result = await map.grep_files.handler({ dir, pattern: 'SWAP_SECRET_MARKER' })
      expect(result).not.toContain('SWAP_SECRET_MARKER')
      expect(swapped).toBe(true)
    } finally {
      spy.mockRestore()
      fs.rmSync(inside, { force: true })
      fs.rmSync(outside, { force: true })
    }
  })
})

describe('imageToolResult', () => {
  it('returns path/size text without vision and never throws for missing files', () => {
    const result = { path: path.join(dir, 'shot.png'), width: 640, height: 480 }
    const text = imageToolResult(result, { supportsVision: false }, '截图')
    expect(text).toContain('640×480')
    expect(text).toContain('shot.png')
    expect(typeof imageToolResult(result, { supportsVision: true }, '截图')).toBe('string')
  })

  it('returns multimodal content for a vision model and resizes wide images', () => {
    const calls = []
    const resized = {
      toPNG: () => Buffer.from('PNGDATA')
    }
    const image = {
      isEmpty: () => false,
      getSize: () => ({ width: 2000, height: 1000 }),
      resize: (options) => {
        calls.push(options)
        return resized
      },
      toPNG: () => Buffer.from('ORIGINAL')
    }
    const result = imageToolResult(
      { path: path.join(dir, 'wide.png'), width: 2000, height: 1000 },
      {
        supportsVision: true,
        nativeImage: { createFromPath: () => image }
      },
      '截图'
    )
    expect(calls).toEqual([{ width: 1280 }])
    expect(result.content[1]).toMatchObject({ type: 'image_url' })
    expect(result.content[1].image_url.url).toContain('base64')
  })
})

describe('clipboard / shell tools', () => {
  const toolsWithClipboard = (clipboard) =>
    Object.fromEntries(defineTools({ ...ctx, clipboard }).map((t) => [t.name, t]))

  it('writes and reads through the injected clipboard', async () => {
    await map.clipboard_write.handler({ text: '剪贴板文本' })
    expect(ctx.clipboard.readText()).toBe('剪贴板文本')
    expect(await map.clipboard_read.handler({})).toBe('剪贴板文本')
  })

  it('awaits delayed clipboard reads', async () => {
    let resolveRead
    const readText = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        })
    )
    const clipboardMap = toolsWithClipboard({ readText })
    const result = clipboardMap.clipboard_read.handler({})

    expect(readText).toHaveBeenCalledOnce()
    resolveRead('延迟文本')
    await expect(result).resolves.toBe('延迟文本')
  })

  it('normalizes reads, preserves empty semantics and truncates to 5000 characters', async () => {
    const readText = vi
      .fn()
      .mockReturnValueOnce('')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce('x'.repeat(5001))
    const clipboardMap = toolsWithClipboard({ readText })

    await expect(clipboardMap.clipboard_read.handler({})).resolves.toBe('(剪贴板为空)')
    await expect(clipboardMap.clipboard_read.handler({})).resolves.toBe('(剪贴板为空)')
    await expect(clipboardMap.clipboard_read.handler({})).resolves.toBe('(剪贴板为空)')
    await expect(clipboardMap.clipboard_read.handler({})).resolves.toBe('0')
    await expect(clipboardMap.clipboard_read.handler({})).resolves.toBe('x'.repeat(5000))
  })

  it('awaits delayed clipboard writes before reporting success', async () => {
    let resolveWrite
    const writeText = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve
        })
    )
    const clipboardMap = toolsWithClipboard({ writeText })
    let settled = false
    const result = clipboardMap.clipboard_write.handler({ text: '延迟写入' })
    const observed = result.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )

    await Promise.resolve()
    expect(writeText).toHaveBeenCalledWith('延迟写入')
    expect(settled).toBe(false)
    resolveWrite()
    await expect(result).resolves.toBe('已写入剪贴板')
    await observed
  })

  it('propagates asynchronous clipboard read and write failures', async () => {
    const readError = new Error('read failed')
    const writeError = new Error('write failed')
    const readMap = toolsWithClipboard({ readText: vi.fn().mockRejectedValue(readError) })
    const writeMap = toolsWithClipboard({ writeText: vi.fn().mockRejectedValue(writeError) })

    await expect(readMap.clipboard_read.handler({})).rejects.toBe(readError)
    await expect(writeMap.clipboard_write.handler({ text: 'x' })).rejects.toBe(writeError)
  })

  it('propagates synchronous clipboard write failures', async () => {
    const writeError = new Error('write failed')
    const writeText = vi.fn(() => {
      throw writeError
    })
    const clipboardMap = toolsWithClipboard({ writeText })

    await expect(clipboardMap.clipboard_write.handler({ text: 'x' })).rejects.toBe(writeError)
  })

  it('open_url allows only http(s)', async () => {
    await map.open_url.handler({ url: 'https://example.com/x' })
    expect(ctx.shell.opened).toEqual(['https://example.com/x'])
    await expect(map.open_url.handler({ url: 'javascript:alert(1)' })).rejects.toThrow(/http/)
  })
})

describe('run_command executes real PowerShell', () => {
  it('returns stdout', async () => {
    const out = await map.run_command.handler({ command: 'Write-Output hello-miniagent' })
    expect(out).toContain('hello-miniagent')
  }, 30000)
})

describe('web_fetch strips html to text', () => {
  it('extracts text and drops script/style tags', async () => {
    vi.stubGlobal('fetch', async () => ({
      text: async () =>
        '<html><head><script>evil()</script></head><body><p>页面正文</p><style>x{}</style></body></html>'
    }))
    const r = await map.web_fetch.handler({ url: 'https://example.com/page' })
    vi.unstubAllGlobals()
    expect(r).toContain('页面正文')
    expect(r).not.toContain('evil')
  })

  it('rejects non-http protocols', async () => {
    await expect(map.web_fetch.handler({ url: 'ftp://x' })).rejects.toThrow(/http/)
  })
})

describe('htmlToText', () => {
  it('decodes entities and collapses whitespace', () => {
    expect(htmlToText('<p>A&amp;B</p>  <p>C</p>')).toBe('A&B C')
  })
})

describe('edit_file does exact string replacement', () => {
  it('replaces a unique match and rejects ambiguous matches', async () => {
    const p = path.join(dir, 'edit-target.txt')
    fs.writeFileSync(p, '第一行 alpha\n第二行 beta\n第三行 alpha\n结尾')
    const r = await map.edit_file.handler({
      path: p,
      oldText: '第二行 beta',
      newText: '第二行 BETA'
    })
    expect(r).toContain('已替换 1 处')
    expect(fs.readFileSync(p, 'utf8')).toContain('BETA')

    await expect(
      map.edit_file.handler({ path: p, oldText: 'alpha', newText: 'X' })
    ).rejects.toThrow(/出现 2 次/)

    const r2 = await map.edit_file.handler({
      path: p,
      oldText: 'alpha',
      newText: 'X',
      replaceAll: true
    })
    expect(r2).toContain('已替换 2 处')
    const after = fs.readFileSync(p, 'utf8')
    expect(after).not.toContain('alpha')
    expect(after.match(/X/g)).toHaveLength(2)
  })

  it('errors on missing match / empty oldText / unauthorized path', async () => {
    const p = path.join(dir, 'edit-target.txt')
    await expect(
      map.edit_file.handler({ path: p, oldText: '不存在的内容', newText: 'y' })
    ).rejects.toThrow(/未找到/)
    await expect(map.edit_file.handler({ path: p, oldText: '', newText: 'y' })).rejects.toThrow(
      /oldText/
    )
    await expect(
      map.edit_file.handler({ path: 'C:\\Windows\\win.ini', oldText: 'a', newText: 'b' })
    ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
  })
})

describe('apply_patch writes through the guard', () => {
  it('adds and updates files relative to the working directory', async () => {
    const p = path.join(dir, 'patch-target.txt')
    fs.writeFileSync(p, 'a\nb\n')
    const message = await map.apply_patch.handler({
      patch: [
        '*** Begin Patch',
        '*** Update File: patch-target.txt',
        '@@',
        ' a',
        '-b',
        '+B',
        '*** Add File: patch-new.txt',
        '+new',
        '*** End Patch'
      ].join('\n')
    })
    expect(message).toContain('修改 patch-target.txt')
    expect(message).toContain('新增 patch-new.txt')
    expect(fs.readFileSync(p, 'utf8')).toBe('a\nB\n')
    expect(fs.readFileSync(path.join(dir, 'patch-new.txt'), 'utf8')).toBe('new')
  })

  it('rejects protected metadata paths', async () => {
    await expect(
      map.apply_patch.handler({
        patch: ['*** Begin Patch', '*** Add File: .git/config', '+x', '*** End Patch'].join('\n')
      })
    ).rejects.toMatchObject({ code: 'PROTECTED_PATH' })
  })
})

describe('grep_files searches file contents', () => {
  beforeAll(() => {
    fs.writeFileSync(path.join(dir, 'code.js'), 'const answer = 42;\nfunction hello() {}\n')
    fs.writeFileSync(path.join(dir, 'sub', 'nested.md'), 'Nested 内容 here\n')
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([1, 2, 0, 3])) // 含 \0 视为二进制
    fs.writeFileSync(path.join(dir, 'huge.txt'), 'match-but-huge'.repeat(120 * 1024))
  })

  it('matches substring case-insensitively with path:line:content output', async () => {
    const r = await map.grep_files.handler({ dir, pattern: 'HELLO' })
    expect(r).toContain('code.js:2')
    expect(r).toContain('function hello() {}')
  })

  it('supports regex mode and ignores binary/oversized files', async () => {
    const r = await map.grep_files.handler({ dir, pattern: '\\d+', isRegex: true })
    expect(r).toContain('code.js:1')
    expect(r).toContain('answer = 42')
    expect(r).not.toContain('bin.dat')
    expect(r).not.toContain('huge.txt')
  })

  it('finds matches in nested subdirectories and respects no-match', async () => {
    const r = await map.grep_files.handler({ dir, pattern: 'nested 内容' })
    expect(r).toContain(path.join('sub', 'nested.md') + ':1')
    expect(await map.grep_files.handler({ dir, pattern: '绝对不存在' })).toBe('(无匹配)')
  })

  it('rejects empty pattern, invalid regex and unauthorized dirs', async () => {
    await expect(map.grep_files.handler({ dir, pattern: '' })).rejects.toThrow(/pattern/)
    await expect(map.grep_files.handler({ dir, pattern: '([', isRegex: true })).rejects.toThrow(
      /正则/
    )
    await expect(
      map.grep_files.handler({ dir: 'C:\\Windows', pattern: 'x' })
    ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' })
  })
})

describe('web_search delegates to the current provider model', () => {
  it('passes the query to the injected search runner', async () => {
    const r = await map.web_search.handler({ query: 'miniagent 工具' })
    expect(r).toContain('联网搜索结果：miniagent 工具')
  })

  it('is not registered when the provider cannot search', () => {
    const names = defineTools({ ...ctx, webSearch: null }).map((t) => t.name)
    expect(names).not.toContain('web_search')
  })
})

describe('update_todo manages the run task list', () => {
  it('add / list / complete / update / remove / clear', async () => {
    expect(await map.update_todo.handler({ action: 'add', content: '调研' })).toContain(
      '[ ] #1 调研'
    )
    expect(await map.update_todo.handler({ action: 'add', content: '实现' })).toContain('#2')
    expect(await map.update_todo.handler({ action: 'complete', id: 1 })).toContain('[x] #1')
    expect(
      await map.update_todo.handler({ action: 'update', id: 2, content: '实现+测试' })
    ).toContain('#2 实现+测试')
    expect(await map.update_todo.handler({ action: 'remove', id: 1 })).not.toContain('#1')
    expect(await map.update_todo.handler({ action: 'list' })).toBe('[ ] #2 实现+测试')
    expect(await map.update_todo.handler({ action: 'clear' })).toBe('(任务清单为空)')
  })

  it('validates action, content and ids', async () => {
    await expect(map.update_todo.handler({ action: 'add', content: '' })).rejects.toThrow(/content/)
    await expect(map.update_todo.handler({ action: 'complete', id: 99 })).rejects.toThrow(/不存在/)
    await expect(map.update_todo.handler({ action: 'bogus' })).rejects.toThrow(/action/)
  })
})

describe('save_memory writes the run memory file', () => {
  it('saves and updates via the injected memoryPath', async () => {
    expect(map.save_memory.description).toContain('不要保存临时测试结论')
    const r1 = await map.save_memory.handler({ name: '用户偏好', content: '中文回复' })
    expect(r1).toContain('已保存')
    const r2 = await map.save_memory.handler({ name: '用户偏好', content: '简洁中文' })
    expect(r2).toContain('已更新')
    expect(fs.readFileSync(ctx.memoryPath, 'utf8')).toContain('简洁中文')
    await expect(map.save_memory.handler({ name: '', content: 'x' })).rejects.toThrow(/名称/)
    ctx.memoryPath = null
    await expect(map.save_memory.handler({ name: 'a', content: 'b' })).rejects.toThrow(/未启用/)
    ctx.memoryPath = path.join(dir, 'agent-memory.md')
  })
})

describe('spawn_agent delegates to the injected runner', () => {
  it('returns the sub-agent conclusion and validates input', async () => {
    expect(await map.spawn_agent.handler({ goal: '统计行数' })).toBe('子Agent结论:统计行数')
    await expect(map.spawn_agent.handler({ goal: ' ' })).rejects.toThrow(/goal/)
    ctx.spawnAgent = undefined
    await expect(map.spawn_agent.handler({ goal: 'x' })).rejects.toThrow(/未启用/)
    ctx.spawnAgent = async ({ goal }) => '子Agent结论:' + goal
  })
})

describe('browser_* tools share one offscreen session', () => {
  it('navigate / click / type / close through a fake window', async () => {
    const fake = {
      destroyed: false,
      isDestroyed() {
        return this.destroyed
      },
      destroy() {
        this.destroyed = true
      },
      async loadURL() {},
      webContents: {
        async executeJavaScript(code) {
          if (code.includes('document.title'))
            return { title: '标题X', url: 'https://b.example/', text: '页面正文' }
          if (code.includes('el.click()')) return '已点击'
          if (code.includes('el.value=')) return '已输入'
          return 'ok'
        }
      }
    }
    const localCtx = { browserFactory: () => fake, todo: { seq: 0, items: [] } }
    const local = Object.fromEntries(defineTools(localCtx).map((t) => [t.name, t]))

    const snap = await local.browser_navigate.handler({ url: 'https://b.example/' })
    expect(snap).toContain('标题X')
    expect(snap).toContain('页面正文')
    expect(await local.browser_click.handler({ selector: '#a' })).toBe('已点击')
    expect(await local.browser_type.handler({ selector: '#i', text: 'hi' })).toBe('已输入')
    await expect(local.browser_navigate.handler({ url: 'javascript:1' })).rejects.toThrow(/http/)
    expect(await local.browser_close.handler({})).toContain('已关闭')
    expect(fake.destroyed).toBe(true)
  })

  it('errors when browserFactory is unavailable', async () => {
    const local = Object.fromEntries(
      defineTools({ cluster: true, todo: { seq: 0, items: [] } }).map((t) => [t.name, t])
    )
    await expect(local.browser_navigate.handler({ url: 'https://b.example/' })).rejects.toThrow(
      /不支持/
    )
  })
})

describe('browser_* tools delegate to the Run-scoped BrowserService', () => {
  it('forwards tabId and returns an untrusted snapshot after navigation', async () => {
    const calls = []
    const localCtx = {
      todo: { seq: 0, items: [] },
      browser: {
        navigate: async (args) => calls.push(['navigate', args]),
        snapshot: async (args) => {
          calls.push(['snapshot', args])
          return JSON.stringify({ untrusted: true, text: 'ok' })
        },
        click: async (args) => calls.push(['click', args]),
        tabs: () => [{ id: 'tab-1', kind: 'agent' }],
        close: async (args) => calls.push(['close', args])
      }
    }
    const local = Object.fromEntries(defineTools(localCtx).map((tool) => [tool.name, tool]))

    const out = await local.browser_navigate.handler({ url: 'https://example.com', tabId: 'tab-1' })
    expect(JSON.parse(out).untrusted).toBe(true)
    expect(calls).toEqual([
      ['navigate', { url: 'https://example.com', tabId: 'tab-1' }],
      ['snapshot', { tabId: 'tab-1' }]
    ])

    await local.browser_click.handler({ tabId: 'tab-1', ref: 2 })
    expect(calls.at(-1)).toEqual(['click', { tabId: 'tab-1', ref: 2 }])
    expect(JSON.parse(await local.browser_tabs.handler({}))).toHaveLength(1)
  })
})

describe('mcp_* tools resolve configured servers', () => {
  it('lists tools and calls a tool against a real spawned server', async () => {
    const server = path.join(os.tmpdir(), 'miniagent-tools-mcp-' + process.pid + '.js')
    fs.writeFileSync(
      server,
      `const rl=require('readline').createInterface({input:process.stdin});
rl.on('line',(l)=>{const m=JSON.parse(l);const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
if(m.method==='initialize')send(m.id,{protocolVersion:'2024-11-05'});
else if(m.method==='tools/list')send(m.id,{tools:[{name:'ping'}]});
else if(m.method==='tools/call')send(m.id,{content:[{type:'text',text:'pong'}]})});`
    )
    ctx.mcpServers.live = { command: process.execPath, args: [server] }
    const list = await map.mcp_list_tools.handler({ server: 'live' })
    expect(list).toContain('- ping:')
    const r = await map.mcp_call_tool.handler({ server: 'live', tool: 'ping' })
    expect(r).toBe('pong')
    fs.rmSync(server, { force: true })
    delete ctx.mcpServers.live
  })

  it('rejects unknown servers', async () => {
    await expect(map.mcp_list_tools.handler({ server: 'nope' })).rejects.toThrow(/未配置/)
    await expect(map.mcp_call_tool.handler({ server: 'nope', tool: 'x' })).rejects.toThrow(/未配置/)
  })

  it('surfaces spawn failures as tool errors', async () => {
    await expect(map.mcp_list_tools.handler({ server: 'dead' })).rejects.toThrow(/MCP/)
  }, 20000)

  it('sandbox:true 的服务器在沙箱开关未开启时 fail closed', async () => {
    ctx.mcpServers.blocked = {
      command: process.execPath,
      args: [],
      sandbox: true
    }
    await expect(map.mcp_list_tools.handler({ server: 'blocked' })).rejects.toThrow(/要求沙箱运行/)
    delete ctx.mcpServers.blocked
  })
})

describe('会话管理工具（session_*）', () => {
  it('session_create 创建子会话并回传 id', async () => {
    const r = JSON.parse(await map.session_create.handler({ title: '子任务' }))
    expect(r).toEqual({
      conversationId: 'c-new',
      title: '子任务',
      parentId: 'c-parent',
      origin: 'agent'
    })
  })

  it('session_send 默认按 chat，显式 agent 时透传 mode', async () => {
    const a = JSON.parse(await map.session_send.handler({ conversationId: 'c1', content: '你好' }))
    expect(a.mode).toBe('chat')
    const b = JSON.parse(
      await map.session_send.handler({ conversationId: 'c1', content: '干活', mode: 'agent' })
    )
    expect(b.mode).toBe('agent')
  })

  it('session_status / session_wait / session_result / session_list 走只读路径', async () => {
    expect(JSON.parse(await map.session_status.handler({ conversationId: 'c1' })).status).toBe(
      'done'
    )
    expect(JSON.parse(await map.session_wait.handler({ conversationId: 'c1' })).timedOut).toBe(
      false
    )
    expect(JSON.parse(await map.session_result.handler({ conversationId: 'c1' })).content).toBe(
      '结果正文'
    )
    const list = JSON.parse(await map.session_list.handler({}))
    expect(Array.isArray(list)).toBe(true)
    expect(list[0].conversationId).toBe('c1')
  })

  it('session_wait 必须等待异步 waitForSession 完成后再返回', async () => {
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const local = Object.fromEntries(
      defineTools({
        cluster: true,
        todo: { seq: 0, items: [] },
        waitForSession: async ({ conversationId }) => {
          await gate
          return { conversationId, status: 'done', timedOut: false }
        }
      }).map((t) => [t.name, t])
    )

    let settled = false
    const pending = local.session_wait.handler({ conversationId: 'c1' }).then((r) => {
      settled = true
      return r
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    release()
    const r = JSON.parse(await pending)
    expect(r).toMatchObject({ conversationId: 'c1', status: 'done', timedOut: false })
  })

  it('session_send 透传 controlMode 与 acceptanceCriteria 给桥接层', async () => {
    const calls = []
    const local = Object.fromEntries(
      defineTools({
        cluster: true,
        todo: { seq: 0, items: [] },
        sendToSession: async (opts) => {
          calls.push(opts)
          return { mode: opts.mode }
        }
      }).map((t) => [t.name, t])
    )

    await local.session_send.handler({
      conversationId: 'c1',
      content: '把任务交出去',
      mode: 'agent',
      controlMode: 'transferred',
      acceptanceCriteria: '回答中包含三项结论'
    })

    expect(calls[0]).toMatchObject({
      conversationId: 'c1',
      content: '把任务交出去',
      mode: 'agent',
      controlMode: 'transferred',
      acceptancePolicy: {
        schemaVersion: 1,
        criteria: '回答中包含三项结论',
        judge: 'parent',
        onTimeout: 'escalate'
      }
    })
  })

  it('会话管理未注入时给出明确错误，而不是静默失败', async () => {
    const bare = Object.fromEntries(
      defineTools({ cluster: true, todo: { seq: 0, items: [] } }).map((t) => [t.name, t])
    )
    await expect(bare.session_create.handler({ title: 'x' })).rejects.toThrow('会话管理未启用')
    await expect(bare.session_send.handler({ conversationId: 'c', content: 'x' })).rejects.toThrow(
      '会话管理未启用'
    )
    await expect(bare.session_status.handler({ conversationId: 'c' })).rejects.toThrow(
      '会话管理未启用'
    )
  })

  it('会话类工具：编排入常规档，查询保持只读（落地方案 §4.1）', () => {
    const w = defineTools(ctx)
    const byName = Object.fromEntries(w.map((t) => [t.name, t]))
    expect(byName.session_create.risk).toBe('routine')
    expect(byName.session_send.risk).toBe('routine')
    expect(byName.session_status.risk).toBe('readonly')
    expect(byName.session_result.risk).toBe('readonly')
    expect(byName.session_list.risk).toBe('readonly')
    expect(byName.session_wait.risk).toBe('readonly')
  })

  it('全量工具风险级快照：新增工具必须显式归类（落地方案 §4.1）', () => {
    const noop = async () => ({})
    const full = defineTools({
      ...ctx,
      runDispatch: noop,
      runPlan: noop,
      runPlanConfirm: noop,
      runPlanReject: noop,
      runTransfer: noop,
      runWait: noop,
      runStatus: noop,
      runResult: noop,
      runCancel: noop
    })
    expect(full).toHaveLength(53)
    expect(Object.fromEntries(full.map((t) => [t.name, t.risk]))).toEqual({
      // 只读（26）
      list_dir: 'readonly',
      read_file: 'readonly',
      search_files: 'readonly',
      grep_files: 'readonly',
      web_fetch: 'readonly',
      web_search: 'readonly',
      update_todo: 'readonly',
      search_workspace_index: 'readonly',
      browser_snapshot: 'readonly',
      browser_wait: 'readonly',
      browser_scroll: 'readonly',
      browser_screenshot: 'readonly',
      browser_tabs: 'readonly',
      computer_list_windows: 'readonly',
      computer_snapshot: 'readonly',
      computer_capture: 'readonly',
      session_status: 'readonly',
      session_wait: 'readonly',
      session_result: 'readonly',
      session_list: 'readonly',
      run_plan: 'readonly',
      run_wait: 'readonly',
      run_status: 'readonly',
      run_result: 'readonly',
      mcp_list_tools: 'readonly',
      request_permission: 'readonly',
      // 常规操作（11）
      write_file: 'routine',
      edit_file: 'routine',
      apply_patch: 'routine',
      save_memory: 'routine',
      spawn_agent: 'routine',
      run_dispatch: 'routine',
      run_transfer: 'routine',
      run_cancel: 'routine',
      run_plan_reject: 'routine',
      session_create: 'routine',
      session_send: 'routine',
      // 有风险的副作用（16）
      run_command: 'side_effect',
      mcp_call_tool: 'side_effect',
      run_plan_confirm: 'side_effect',
      clipboard_read: 'side_effect',
      clipboard_write: 'side_effect',
      open_url: 'side_effect',
      browser_navigate: 'side_effect',
      browser_click: 'side_effect',
      browser_type: 'side_effect',
      browser_close: 'side_effect',
      computer_click: 'side_effect',
      computer_type: 'side_effect',
      computer_key: 'side_effect',
      computer_input: 'side_effect',
      computer_scroll: 'side_effect',
      computer_stop: 'side_effect'
    })
  })
})
