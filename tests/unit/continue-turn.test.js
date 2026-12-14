import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createContinueTurn, isAgentTurn } = require('../../electron/main/agent/continue-turn')

function fixture() {
  const db = {
    prepare: vi.fn(() => ({ get: vi.fn(() => undefined) }))
  }
  const repos = {
    getConversation: vi.fn(),
    listMessages: vi.fn(),
    getMessage: vi.fn(),
    assertNoActiveRun: vi.fn(),
    softDeleteMessagesFrom: vi.fn()
  }
  const agent = { startAgentRun: vi.fn(async (o) => ({ runId: 'run-new', ...o })) }
  const gateway = {
    regenerate: vi.fn(async () => ({ assistantMsgId: 'a-plain' })),
    editResend: vi.fn(async () => ({ assistantMsgId: 'a-edit' })),
    abortStreamsOf: vi.fn()
  }
  const service = createContinueTurn({
    dbm: { get: () => db },
    repos,
    agent,
    gateway
  })
  return { db, repos, agent, gateway, service }
}

const conv = { id: 'c1', permission: 'autonomous' }

describe('Agent 轮次的继续对话', () => {
  it('重新生成 Agent 轮次时整轮重跑并保留项目/权限/知识库', async () => {
    const { repos, agent, gateway, service } = fixture()
    repos.getConversation.mockReturnValue(conv)
    repos.listMessages.mockReturnValue([
      {
        id: 'u1',
        role: 'user',
        seq: 1,
        content: '分析项目',
        meta: JSON.stringify({ agent: true, kbIds: ['kb1'] })
      },
      { id: 'a1', role: 'assistant', seq: 2, content: '旧回复' }
    ])

    const result = await service.regenerate('c1')

    expect(repos.assertNoActiveRun).toHaveBeenCalledWith(expect.anything(), 'c1')
    expect(gateway.abortStreamsOf).toHaveBeenCalledWith('c1', 'agent-regenerate')
    expect(repos.softDeleteMessagesFrom).toHaveBeenCalledWith(expect.anything(), 'c1', 1)
    expect(agent.startAgentRun).toHaveBeenCalledWith({
      conversationId: 'c1',
      goal: '分析项目',
      permission: 'autonomous',
      cluster: false,
      kbIds: ['kb1']
    })
    expect(gateway.regenerate).not.toHaveBeenCalled()
    expect(result).toMatchObject({ runId: 'run-new' })
  })

  it('普通轮次仍走网关重新生成', async () => {
    const { repos, agent, gateway, service } = fixture()
    repos.getConversation.mockReturnValue(conv)
    repos.listMessages.mockReturnValue([
      { id: 'u1', role: 'user', seq: 1, content: '普通问题', meta: null },
      { id: 'a1', role: 'assistant', seq: 2, content: '旧回复' }
    ])

    const result = await service.regenerate('c1')

    expect(gateway.regenerate).toHaveBeenCalledWith('c1')
    expect(agent.startAgentRun).not.toHaveBeenCalled()
    expect(result).toMatchObject({ assistantMsgId: 'a-plain' })
  })

  it('编辑重发 Agent 用户消息时以新内容重跑 Agent', async () => {
    const { repos, agent, gateway, service } = fixture()
    repos.getConversation.mockReturnValue(conv)
    repos.getMessage.mockReturnValue({
      id: 'u1',
      conversationId: 'c1',
      role: 'user',
      seq: 1,
      meta: JSON.stringify({ agent: true })
    })

    await service.editResend({ msgId: 'u1', content: '改后的目标' })

    expect(repos.softDeleteMessagesFrom).toHaveBeenCalledWith(expect.anything(), 'c1', 1)
    expect(agent.startAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c1', goal: '改后的目标' })
    )
    expect(gateway.editResend).not.toHaveBeenCalled()
  })

  it('编辑重发普通消息仍走网关', async () => {
    const { repos, agent, gateway, service } = fixture()
    repos.getConversation.mockReturnValue(conv)
    repos.getMessage.mockReturnValue({
      id: 'u1',
      conversationId: 'c1',
      role: 'user',
      seq: 1,
      meta: null
    })

    await service.editResend({ msgId: 'u1', content: '改后的普通问题' })

    expect(gateway.editResend).toHaveBeenCalledWith({ msgId: 'u1', content: '改后的普通问题' })
    expect(agent.startAgentRun).not.toHaveBeenCalled()
  })

  it('没有可用模型时不删除历史，也不启动 Agent', async () => {
    const { repos, agent, gateway, service } = fixture()
    repos.getConversation.mockReturnValue(conv)
    repos.listMessages.mockReturnValue([
      {
        id: 'u1',
        role: 'user',
        seq: 1,
        content: '分析项目',
        meta: JSON.stringify({ agent: true })
      },
      { id: 'a1', role: 'assistant', seq: 2, content: '旧回复' }
    ])
    gateway.resolveModel = vi.fn(() => ({ provider: null, model: null }))

    await expect(service.regenerate('c1')).rejects.toThrow(/未配置模型服务/)
    expect(repos.softDeleteMessagesFrom).not.toHaveBeenCalled()
    expect(agent.startAgentRun).not.toHaveBeenCalled()
  })

  it('空内容不重跑 Agent，也不删除历史', async () => {
    const { repos, agent, service } = fixture()
    repos.getConversation.mockReturnValue(conv)
    repos.getMessage.mockReturnValue({
      id: 'u1',
      conversationId: 'c1',
      role: 'user',
      seq: 1,
      meta: JSON.stringify({ agent: true })
    })

    await expect(service.editResend({ msgId: 'u1', content: '   ' })).rejects.toThrow(/不能为空/)
    expect(repos.softDeleteMessagesFrom).not.toHaveBeenCalled()
    expect(agent.startAgentRun).not.toHaveBeenCalled()
  })

  it('旧数据没有 meta 标记时用 Run 的用户消息外键识别 Agent 轮次', () => {
    const get = vi.fn(() => ({ 1: 1 }))
    const db = { prepare: vi.fn(() => ({ get })) }
    expect(isAgentTurn(db, { id: 'u-legacy', role: 'user', meta: null })).toBe(true)
    expect(get).toHaveBeenCalledWith('u-legacy')
  })
})
