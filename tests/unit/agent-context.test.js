import { describe, expect, it } from 'vitest'
import { DEFAULT_MAX_CHARS, groupUnits, trimAgentMessages } from '../../electron/main/agent/context'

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

  it('keeps the newest tool pair even when it alone exceeds the budget', () => {
    const messages = [
      { role: 'system', content: 'S' },
      { role: 'user', content: '目标' },
      ...toolPair('huge', 30000)
    ]
    const trimmed = trimAgentMessages(messages, 2000)
    expect(trimmed.some((m) => m.role === 'tool' && m.tool_call_id === 'huge')).toBe(true)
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
