import { describe, expect, it } from 'vitest'
import { truncateText } from '../../electron/main/agent/truncate'

describe('truncateText', () => {
  it('keeps short text unchanged', () => {
    expect(truncateText('hello', { maxChars: 20 })).toBe('hello')
  })

  it('keeps head and tail and reports omitted characters', () => {
    const text = `HEAD${'x'.repeat(100)}TAIL`
    const out = truncateText(text, { maxChars: 30, headRatio: 0.5 })
    expect(out.startsWith('HEAD')).toBe(true)
    expect(out.endsWith('TAIL')).toBe(true)
    expect(out).toContain('中间省略')
    expect(out.length).toBeLessThan(text.length)
  })

  it('never exceeds the requested cap when the cap can fit the marker', () => {
    const text = 'a'.repeat(5000)
    const out = truncateText(text, { maxChars: 500 })
    expect(out.length).toBeLessThanOrEqual(500)
    expect(out).toContain('中间省略')
  })

  it('clamps the head ratio to a usable range', () => {
    const text = 'a'.repeat(1000)
    const out = truncateText(text, { maxChars: 100, headRatio: 10 })
    expect(out.length).toBeLessThan(200)
    expect(out).toContain('中间省略')
  })
})
