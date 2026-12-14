import { describe, expect, it } from 'vitest'
import {
  CONTEXT_BUDGET_PRESETS,
  resolveContextBudgetChars
} from '../../electron/main/agent/context-policy'

describe('resolveContextBudgetChars', () => {
  it('prefers run override, then project, then agent policy', () => {
    expect(
      resolveContextBudgetChars({ runChars: 200000, projectChars: 120000, agentChars: 20000 })
    ).toBe(200000)
    expect(resolveContextBudgetChars({ projectChars: 120000, agentChars: 20000 })).toBe(120000)
    expect(resolveContextBudgetChars({ agentChars: 20000 })).toBe(20000)
  })

  it('returns null when no layer sets a budget', () => {
    expect(resolveContextBudgetChars({})).toBeNull()
    expect(resolveContextBudgetChars()).toBeNull()
  })

  it('ignores invalid, zero and negative values', () => {
    expect(
      resolveContextBudgetChars({ runChars: 0, projectChars: -1, agentChars: 'abc' })
    ).toBeNull()
    expect(resolveContextBudgetChars({ runChars: '32000' })).toBe(32000)
    expect(resolveContextBudgetChars({ runChars: 1234.9 })).toBe(1234)
  })

  it('offers the chat / code / analysis presets', () => {
    expect(CONTEXT_BUDGET_PRESETS.map((p) => p.chars)).toEqual([20000, 120000, 200000])
  })
})
