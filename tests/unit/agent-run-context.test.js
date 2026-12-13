import { describe, expect, it } from 'vitest'
import {
  buildRunMessages,
  buildRunSystemMessage,
  computeContextBudgets,
  createUsageCalibration
} from '../../electron/main/agent/run-context'

describe('computeContextBudgets', () => {
  it('derives soft/hard budgets and a scaled tool output cap', () => {
    expect(computeContextBudgets(12000)).toEqual({
      contextChars: 12000,
      softBudget: 8400,
      hardBudget: 10800,
      toolOutputChars: 4320
    })
  })

  it('keeps a floor for tiny or invalid budgets', () => {
    expect(computeContextBudgets(0)).toEqual({
      contextChars: 2000,
      softBudget: 2000,
      hardBudget: 2000,
      toolOutputChars: 2000
    })
  })
})

describe('buildRunSystemMessage', () => {
  it('caps the system prompt at half of the context budget', () => {
    const message = buildRunSystemMessage({
      contextChars: 4000,
      workingDir: 'C:\\work',
      permission: 'confirm',
      projectInstructions: 'P'.repeat(20000),
      memoryText: 'M'.repeat(8000)
    })
    expect(message.role).toBe('system')
    expect(message.content.length).toBeLessThanOrEqual(2000)
    expect(message.content).toContain('你是运行在用户 Windows 桌面上的 Agent')
    expect(message.content).toContain('当前权限为变更前确认')
  })
})

describe('buildRunMessages', () => {
  const system = { role: 'system', content: 'S' }

  it('builds context + goal when there is no checkpoint', () => {
    const { baseMessages, messages } = buildRunMessages({
      systemMessage: system,
      context: [{ role: 'assistant', content: '旧回答' }],
      goal: '新目标',
      checkpoint: null
    })
    expect(messages).toEqual(baseMessages)
    expect(messages).toEqual([
      system,
      { role: 'assistant', content: '旧回答' },
      { role: 'user', content: '新目标' }
    ])
  })

  it('reuses checkpoint messages but replaces the system prompt', () => {
    const fresh = { role: 'system', content: 'fresh' }
    const { messages } = buildRunMessages({
      systemMessage: fresh,
      context: [],
      goal: '目标',
      checkpoint: { messages: [system, { role: 'user', content: '目标' }] }
    })
    expect(messages[0]).toBe(fresh)
    expect(messages[1]).toEqual({ role: 'user', content: '目标' })
  })
})

describe('createUsageCalibration', () => {
  it('aggregates prompt tokens and message chars', () => {
    const calibration = createUsageCalibration()
    calibration.add([{ role: 'user', content: 'abcd' }], { prompt_tokens: 2 })
    calibration.add([{ role: 'user', content: 'abcdefgh' }], { prompt_tokens: 4 })
    expect(calibration.summary()).toEqual({
      samples: 2,
      chars: 12,
      tokens: 6,
      charsPerToken: 2
    })
  })

  it('ignores calls without usage', () => {
    const calibration = createUsageCalibration()
    calibration.add([{ role: 'user', content: 'x' }], null)
    calibration.add([{ role: 'user', content: 'x' }], { prompt_tokens: 0 })
    expect(calibration.summary()).toBeNull()
  })
})
