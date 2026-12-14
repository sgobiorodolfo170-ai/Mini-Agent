import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { requestUsage, ROW_ORDER } = require('../../electron/main/context-usage')

const rowMap = (usage) => Object.fromEntries(usage.rows.map((row) => [row.id, row.chars]))

describe('requestUsage', () => {
  it('classifies every message role and tool schema of a real request', () => {
    const usage = requestUsage({
      messages: [
        { role: 'system', content: 'x'.repeat(100) },
        { role: 'user', content: '目标' },
        { role: 'assistant', content: '回答' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'c1', content: '工具结果' }
      ],
      tools: [{ name: 'read_file', description: '读文件' }],
      limitChars: 128000 * 2
    })
    const rows = rowMap(usage)
    expect(rows.system).toBe(100)
    expect(rows.user).toBe(2)
    expect(rows.assistant).toBe(2)
    expect(rows.toolCalls).toBe(
      JSON.stringify([
        { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }
      ]).length
    )
    expect(rows.toolResults).toBe(4)
    expect(rows.tools).toBe(JSON.stringify([{ name: 'read_file', description: '读文件' }]).length)
    expect(usage.limitChars).toBe(256000)
    expect(usage.usedChars).toBe(usage.rows.reduce((sum, row) => sum + row.chars, 0))
    // 固定展示顺序，不随消息顺序变化
    expect(usage.rows.map((row) => row.id)).toEqual(
      ROW_ORDER.filter((id) => rows[id] !== undefined)
    )
  })

  it('splits optional system blocks and never exceeds the system length', () => {
    // 系统提示只有 30 字符：知识库/项目/记忆按顺序裁剪，剩余仍归入系统提示
    const usage = requestUsage({
      messages: [{ role: 'system', content: 'x'.repeat(30) }],
      parts: { knowledge: 100, project: 100, memory: 100 }
    })
    const rows = rowMap(usage)
    expect(rows.knowledge).toBe(30)
    expect(rows.project).toBeUndefined()
    expect(rows.memory).toBeUndefined()
    expect(rows.system).toBeUndefined()
    expect(usage.usedChars).toBe(30)
  })

  it('labels secondary system messages per caller (summary vs knowledge)', () => {
    const messages = [
      { role: 'system', content: 'main' },
      { role: 'system', content: 'second' }
    ]
    expect(rowMap(requestUsage({ messages })).summary).toBe(6)
    expect(rowMap(requestUsage({ messages, extraSystemCategory: 'knowledge' })).knowledge).toBe(6)
  })

  it('skips empty categories and normalizes a missing limit', () => {
    const usage = requestUsage({ messages: [{ role: 'user', content: '' }] })
    expect(usage.rows).toEqual([])
    expect(usage.usedChars).toBe(0)
    expect(usage.limitChars).toBe(0)
  })
})
