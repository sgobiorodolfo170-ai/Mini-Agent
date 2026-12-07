import { describe, expect, it } from 'vitest'
import { GatewayError, parseRetryAfter } from '../../electron/main/gateway/client'

describe('parseRetryAfter', () => {
  it('parses delay-seconds', () => {
    expect(parseRetryAfter('2')).toBe(2000)
    expect(parseRetryAfter('0')).toBe(0)
    expect(parseRetryAfter(' 15 ')).toBe(15000)
  })

  it('parses HTTP-date relative to now', () => {
    const now = Date.parse('2026-12-07T00:00:00Z')
    expect(parseRetryAfter('Mon, 07 Dec 2026 00:00:05 GMT', now)).toBe(5000)
    expect(parseRetryAfter('Mon, 07 Dec 2026 00:00:00 GMT', now - 1000)).toBe(1000)
  })

  it('returns null for absent or malformed values', () => {
    expect(parseRetryAfter(null)).toBeNull()
    expect(parseRetryAfter('')).toBeNull()
    expect(parseRetryAfter('later')).toBeNull()
  })
})

describe('GatewayError retry metadata', () => {
  it('carries retryAfterMs only when it is a finite non-negative number', () => {
    expect(new GatewayError('rate_limited', 429, 'x', { retryAfterMs: 3000 }).retryAfterMs).toBe(
      3000
    )
    expect(new GatewayError('rate_limited', 429, 'x', { retryAfterMs: -1 }).retryAfterMs).toBeNull()
    expect(new GatewayError('rate_limited', 429, 'x').retryAfterMs).toBeNull()
  })
})
