// E4：命令预审（auto_review）——严格 JSON 解析、失败一律 ask、提示词含沙箱边界。
import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  reviewCommand,
  parseReview,
  buildReviewMessages
} = require('../../electron/main/agent/auto-review')

function deps(chatOnce, overrides = {}) {
  return {
    dbm: { get: () => ({}) },
    repos: {
      listAllKeysWithSecret: () => [{ id: 'k1', providerId: 'p1', secretEnc: 'enc' }]
    },
    scheduler: { pickKey: () => ({ id: 'k1', secretEnc: 'enc' }) },
    resolveModel: () => ({
      provider: { id: 'p1', base_url: 'https://x', protocol: 'openai' },
      model: 'm1'
    }),
    decryptSecret: async () => 'sk-test',
    chatOnce,
    ...overrides
  }
}

describe('parseReview', () => {
  it('接受纯 JSON 与代码块包裹，拒绝非法 decision', () => {
    expect(parseReview('{"decision":"allow","reason":"只读"}')).toEqual({
      decision: 'allow',
      reason: '只读'
    })
    expect(parseReview('```json\n{"decision":"ask","reason":"删文件"}\n```')).toMatchObject({
      decision: 'ask'
    })
    expect(parseReview('{"decision":"yes"}')).toBeNull()
    expect(parseReview('不是 JSON')).toBeNull()
  })
})

describe('buildReviewMessages', () => {
  it('带命令、工作目录、授权目录与网络档说明', () => {
    const messages = buildReviewMessages({
      command: 'npm install',
      cwd: 'D:\\work',
      dirs: ['D:\\work', 'D:\\cache'],
      route: 'net'
    })
    const text = messages.map((m) => m.content).join('\n')
    expect(text).toContain('npm install')
    expect(text).toContain('D:\\work')
    expect(text).toContain('D:\\cache')
    expect(text).toContain('域名白名单代理')
    expect(text).toContain('"decision":"allow"|"ask"')
  })
})

describe('reviewCommand', () => {
  it('模型返回 allow 时透传 allow 与理由', async () => {
    const chatOnce = vi.fn(async () => ({ content: '{"decision":"allow","reason":"只读查询"}' }))
    const r = await reviewCommand(deps(chatOnce), {
      conversationId: 'c1',
      command: 'Get-ChildItem',
      cwd: 'D:\\work',
      dirs: ['D:\\work'],
      route: 'offline'
    })
    expect(r).toMatchObject({ ok: true, decision: 'allow', source: 'model' })
    expect(chatOnce).toHaveBeenCalledTimes(1)
  })

  it('模型返回 ask / 无法解析 / 调用失败时一律 ask', async () => {
    const ask = await reviewCommand(
      deps(async () => ({ content: '{"decision":"ask","reason":"不确定"}' })),
      { conversationId: 'c1', command: 'x', cwd: 'D:\\', dirs: [], route: 'offline' }
    )
    expect(ask).toMatchObject({ decision: 'ask', ok: true })
    const bad = await reviewCommand(
      deps(async () => ({ content: '好的' })),
      {
        conversationId: 'c1',
        command: 'x',
        cwd: 'D:\\',
        dirs: [],
        route: 'offline'
      }
    )
    expect(bad).toMatchObject({ decision: 'ask', ok: false, source: 'parse' })
    const failed = await reviewCommand(
      deps(async () => {
        throw new Error('timeout')
      }),
      { conversationId: 'c1', command: 'x', cwd: 'D:\\', dirs: [], route: 'offline' }
    )
    expect(failed).toMatchObject({ decision: 'ask', ok: false, source: 'error' })
  })

  it('没有可用模型/Key 时不调用模型', async () => {
    const chatOnce = vi.fn()
    const noModel = await reviewCommand(
      deps(chatOnce, { resolveModel: () => ({ provider: null, model: null }) }),
      { conversationId: 'c1', command: 'x', cwd: 'D:\\', dirs: [], route: 'offline' }
    )
    expect(noModel).toMatchObject({ ok: false, source: 'unavailable' })
    const noKey = await reviewCommand(
      deps(chatOnce, { repos: { listAllKeysWithSecret: () => [] } }),
      { conversationId: 'c1', command: 'x', cwd: 'D:\\', dirs: [], route: 'offline' }
    )
    expect(noKey).toMatchObject({ ok: false, source: 'unavailable' })
    expect(chatOnce).not.toHaveBeenCalled()
  })

  it('过长命令不送审，直接 ask', async () => {
    const chatOnce = vi.fn()
    const r = await reviewCommand(deps(chatOnce), {
      conversationId: 'c1',
      command: 'x'.repeat(5000),
      cwd: 'D:\\',
      dirs: [],
      route: 'offline'
    })
    expect(r).toMatchObject({ ok: false, source: 'guard' })
    expect(chatOnce).not.toHaveBeenCalled()
  })
})
