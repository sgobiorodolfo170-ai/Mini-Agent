import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MAX_CHARS,
  MIN_MESSAGE_CHARS,
  compactAgentMessages,
  groupUnits,
  messageChars,
  planAgentContext,
  renderDroppedTranscript,
  trimAgentMessages,
  withContextSummary
} from '../../electron/main/agent/context'

function toolPair(id, size) {
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{}' } }]
    },
    { role: 'tool', tool_call_id: id, content: 'x'.repeat(size) }
  ]
}

describe('groupUnits', () => {
  it('keeps assistant tool_calls and its tool results in one unit', () => {
    const units = groupUnits(toolPair('c1', 10))
    expect(units).toHaveLength(1)
    expect(units[0]).toHaveLength(2)
  })

  it('drops orphan tool messages instead of sending them to the model', () => {
    const units = groupUnits([{ role: 'tool', tool_call_id: 'lost', content: 'x' }])
    expect(units).toEqual([])
  })
})

describe('trimAgentMessages', () => {
  it('always keeps system and the first user goal', () => {
    const messages = [
      { role: 'system', content: 'S' },
      { role: 'user', content: '目标' },
      ...toolPair('old', 5000),
      ...toolPair('new', 5000)
    ]
    const trimmed = trimAgentMessages(messages, 2500)
    expect(trimmed[0]).toBe(messages[0])
    expect(trimmed.some((m) => m.role === 'user' && m.content === '目标')).toBe(true)
    expect(
      trimmed.some((m) => m.role === 'system' && String(m.content).includes('上下文已裁剪'))
    ).toBe(true)
  })

  it('drops the oldest complete tool pair first and never leaves an orphan tool', () => {
    const messages = [
      { role: 'system', content: 'S' },
      { role: 'user', content: '目标' },
      ...toolPair('old', 5000),
      ...toolPair('new', 5000),
      { role: 'assistant', content: '完成' }
    ]
    const trimmed = trimAgentMessages(messages, 7000)
    const ids = trimmed.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)
    expect(ids).toContain('new')
    expect(ids).not.toContain('old')
    expect(trimmed.filter((m) => m.role === 'assistant' && m.tool_calls).length).toBe(ids.length)
  })

  it('keeps the newest tool pair but truncates it to the budget', () => {
    const messages = [
      { role: 'system', content: 'S' },
      { role: 'user', content: '目标' },
      ...toolPair('huge', 30000)
    ]
    const trimmed = trimAgentMessages(messages, 2000)
    const tool = trimmed.find((m) => m.role === 'tool' && m.tool_call_id === 'huge')
    expect(tool).toBeTruthy()
    expect(String(tool.content).length).toBeLessThan(30000)
    expect(String(tool.content)).toContain('内容已截断')
    const total = trimmed.reduce((chars, message) => chars + messageChars(message), 0)
    expect(total).toBeLessThanOrEqual(2000)
  })

  it('uses the documented default when no budget is configured', () => {
    const messages = [
      { role: 'system', content: 'S' },
      { role: 'user', content: '目标' },
      ...toolPair('a', DEFAULT_MAX_CHARS - 100)
    ]
    const trimmed = trimAgentMessages(messages, undefined)
    expect(trimmed.some((m) => m.tool_call_id === 'a')).toBe(true)
  })

  it('counts image parts with a bounded cost instead of base64 length', () => {
    const messages = [
      { role: 'system', content: 'S' },
      { role: 'user', content: '目标' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(50000) } }
        ]
      }
    ]
    const trimmed = trimAgentMessages(messages, 2000)
    expect(trimmed).toHaveLength(3)
    expect(trimmed.at(-1).content[1].type).toBe('image_url')
  })
})

describe('planAgentContext / compactAgentMessages', () => {
  const messages = () => [
    { role: 'system', content: 'S' },
    { role: 'user', content: '目标' },
    ...toolPair('old', 5000),
    ...toolPair('new', 5000),
    { role: 'assistant', content: '完成' }
  ]

  it('plans kept and dropped units with a stable dropped size', () => {
    const plan = planAgentContext(messages(), 7000)
    expect(plan.droppedUnits).toHaveLength(1)
    expect(plan.droppedChars).toBeGreaterThan(5000)
    expect(plan.kept.some((m) => m.tool_call_id === 'new')).toBe(true)
    expect(plan.kept.some((m) => m.tool_call_id === 'old')).toBe(false)
  })

  it('renders dropped transcript without image base64', () => {
    const transcript = renderDroppedTranscript([
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(5000) } }
          ]
        }
      ]
    ])
    expect(transcript).toContain('看图')
    expect(transcript).toContain('[图片]')
    expect(transcript).not.toContain('base64')
  })

  it('replaces dropped units with a summary when the summarizer succeeds', async () => {
    const summarize = vi.fn(async () => '已完成 old 读取；下一步处理 new')
    const result = await compactAgentMessages(messages(), 7000, summarize)
    expect(result.compacted).toBe(true)
    expect(result.droppedUnits).toBe(1)
    expect(result.messages.some((m) => String(m.content).includes('上下文摘要'))).toBe(true)
    expect(result.messages.some((m) => m.tool_call_id === 'new')).toBe(true)
    expect(result.messages.some((m) => m.tool_call_id === 'old')).toBe(false)
    expect(summarize).toHaveBeenCalledTimes(1)
  })

  it('falls back to trimming when the summarizer fails or returns empty', async () => {
    const result = await compactAgentMessages(messages(), 7000, async () => {
      throw new Error('summary down')
    })
    expect(result.compacted).toBe(false)
    expect(result.messages.some((m) => String(m.content).includes('上下文已裁剪'))).toBe(true)
  })

  it('adds an extra-cut note when new units were dropped after the summary', () => {
    const out = withContextSummary(messages(), 7000, '摘要', 0)
    expect(out.some((m) => String(m.content).includes('摘要之后又有 1 段'))).toBe(true)
  })

  it('counts the summary against the budget', () => {
    const out = withContextSummary(messages(), 4000, 'S'.repeat(3000), 0)
    const total = out.reduce((chars, message) => chars + messageChars(message), 0)
    expect(total).toBeLessThanOrEqual(4000)
    expect(out.some((m) => String(m.content).includes('上下文摘要'))).toBe(true)
  })

  it('never shrinks the system identity message', () => {
    const system = { role: 'system', content: 'S' }
    const out = trimAgentMessages(
      [system, { role: 'user', content: '目标' }, ...toolPair('huge', 10000)],
      2000
    )
    expect(out[0]).toEqual(system)
  })

  it('keeps a minimum of each message when shrinking', () => {
    const out = trimAgentMessages(
      [
        { role: 'system', content: 'S' },
        { role: 'user', content: '目标' },
        ...toolPair('a', 5000),
        ...toolPair('b', 5000)
      ],
      1000
    )
    for (const message of out) {
      if (message.role === 'tool') {
        expect(String(message.content).length).toBeGreaterThanOrEqual(MIN_MESSAGE_CHARS)
      }
    }
  })

  it('keeps a realistic run request (large system + 20KB tool result) within the hard budget', () => {
    const system = { role: 'system', content: 'S'.repeat(6000) }
    const goal = { role: 'user', content: '修复构建失败' }
    const old = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: 'O'.repeat(2000)
    }))
    const messages = [system, goal, ...old, ...toolPair('newest', 20000)]
    const budget = 10800
    const out = trimAgentMessages(messages, budget)

    expect(out[0]).toBe(system)
    expect(out.some((m) => m.content === '修复构建失败')).toBe(true)
    expect(out.some((m) => m.tool_call_id === 'newest')).toBe(true)
    expect(out.reduce((chars, m) => chars + messageChars(m), 0)).toBeLessThanOrEqual(budget)
    // 每个 tool 消息都必须有配对的 assistant.tool_calls，不能出现孤立 tool。
    for (let index = 0; index < out.length; index++) {
      if (out[index].role !== 'tool') continue
      const callId = out[index].tool_call_id
      const paired = out
        .slice(0, index)
        .some((m) => (m.tool_calls || []).some((call) => call.id === callId))
      expect(paired).toBe(true)
    }

    const summarized = withContextSummary(messages, budget, '摘要'.repeat(500), 0)
    expect(summarized.reduce((chars, m) => chars + messageChars(m), 0)).toBeLessThanOrEqual(budget)
  })
})
