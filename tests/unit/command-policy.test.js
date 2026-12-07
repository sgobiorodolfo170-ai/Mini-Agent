import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RULES,
  evaluateParsed,
  loadPolicy,
  matchPrefix,
  normalizeRule
} from '../../electron/main/agent/command-policy'

function parsed(...commands) {
  return {
    ok: true,
    source: 'ast',
    commands: commands.map((argv) => ({ argv })),
    errors: []
  }
}

describe('command policy rules', () => {
  it('normalizes a valid rule and rejects bad star placement', () => {
    expect(
      normalizeRule(
        { id: 'r1', match: ['git', 'push', '*'], decision: 'prompt', justification: 'x' },
        0
      )
    ).toMatchObject({
      rule: { id: 'r1', decision: 'prompt', match: ['git', 'push', '*'] }
    })
    expect(normalizeRule({ match: ['*', 'git'], decision: 'allow' }, 0).error).toContain('末尾')
    expect(normalizeRule({ match: ['git'], decision: 'nope' }, 0).error).toContain('decision')
  })

  it('loads user rules and keeps defaults as fallback', () => {
    const policy = loadPolicy(
      JSON.stringify({
        rules: [{ id: 'allow-status', match: ['git', 'status'], decision: 'allow' }]
      })
    )
    expect(policy.errors).toEqual([])
    expect(policy.rules).toHaveLength(1)
    expect(policy.defaults).toBe(DEFAULT_RULES)
  })

  it('rejects a policy with any invalid rule instead of partially loading it', () => {
    const policy = loadPolicy(
      JSON.stringify({
        rules: [
          { id: 'ok', match: ['git'], decision: 'allow' },
          { id: 'bad', match: ['*', 'x'], decision: 'prompt' }
        ]
      })
    )
    expect(policy.rules).toEqual([])
    expect(policy.errors.length).toBe(1)
  })

  it('matches command names by basename and paths exactly', () => {
    expect(matchPrefix(['C:\\Program Files\\Git\\cmd\\git.exe', 'status'], ['git', 'status'])).toBe(
      true
    )
    expect(matchPrefix(['C:\\bin\\git.exe', 'status'], ['C:\\bin\\git.exe', 'status'])).toBe(true)
    expect(matchPrefix(['C:\\other\\git.exe', 'status'], ['C:\\bin\\git.exe', 'status'])).toBe(
      false
    )
  })

  it('supports a trailing wildcard and rejects a missing prefix token', () => {
    expect(matchPrefix(['git', 'push', 'origin', 'main'], ['git', 'push', '*'])).toBe(true)
    expect(matchPrefix(['git', 'push'], ['git', 'push', '*'])).toBe(true)
    expect(matchPrefix(['git'], ['git', 'push'])).toBe(false)
  })
})

describe('evaluateParsed', () => {
  const policy = loadPolicy(
    JSON.stringify({
      rules: [
        { id: 'allow-status', match: ['git', 'status'], decision: 'allow' },
        { id: 'deny-format', match: ['format'], decision: 'forbidden', justification: '危险' }
      ]
    })
  )

  it('lets a user allow override the default prompt for the same command', () => {
    const user = evaluateParsed(parsed(['git', 'status']), policy)
    expect(user).toMatchObject({ decision: 'allow', ruleId: 'allow-status', source: 'user' })
    const fallback = evaluateParsed(parsed(['git', 'clean']), policy)
    expect(fallback).toMatchObject({ decision: 'prompt', ruleId: 'default-git-clean' })
  })

  it('takes the strongest decision across a pipeline', () => {
    const result = evaluateParsed(parsed(['git', 'status'], ['format', 'D:']), policy)
    expect(result.decision).toBe('forbidden')
    expect(result.ruleId).toBe('deny-format')
  })

  it('returns none for unparsed input so callers can fall back to regex', () => {
    const result = evaluateParsed(
      { ok: false, source: 'fallback', commands: [{ argv: ['git', 'push'] }], errors: ['bad'] },
      policy
    )
    expect(result).toMatchObject({ decision: 'none', parseStatus: 'fallback' })
  })

  it('marks encoded commands for forced confirmation', () => {
    const result = evaluateParsed(
      { ...parsed(['powershell', '-EncodedCommand', 'x']), encoded: true },
      policy
    )
    expect(result.encoded).toBe(true)
  })
})
