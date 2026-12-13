import { describe, expect, it } from 'vitest'
import {
  CHARS_PER_TOKEN,
  DEFAULT_CONTEXT_CHARS,
  contextCharsForModel,
  normalizeModelInfo,
  supportsTools,
  supportsVision
} from '../../electron/main/gateway/model-info'

describe('model-info', () => {
  it('normalizes missing fields to legacy-safe defaults', () => {
    expect(normalizeModelInfo({ id: 'm1' })).toEqual({
      id: 'm1',
      label: '',
      hint: '',
      maxTokens: null,
      maxChars: null,
      contextWindow: null,
      charsPerToken: CHARS_PER_TOKEN,
      vision: false,
      tools: true,
      reasoning: false
    })
    expect(normalizeModelInfo(null)).toMatchObject({ id: '', tools: true, vision: false })
  })

  it('keeps tools enabled unless explicitly false', () => {
    expect(supportsTools({})).toBe(true)
    expect(supportsTools({ tools: false })).toBe(false)
    expect(supportsTools({ tools: 'yes' })).toBe(true)
  })

  it('reads vision only from an explicit true', () => {
    expect(supportsVision({ vision: true })).toBe(true)
    expect(supportsVision({ vision: 'true' })).toBe(false)
  })

  it('uses maxChars when no contextWindow is configured', () => {
    expect(contextCharsForModel({ maxChars: 8000 })).toBe(8000)
    expect(contextCharsForModel({}, 6000)).toBe(6000)
  })

  it('converts contextWindow to conservative character budget', () => {
    expect(contextCharsForModel({ contextWindow: 128000 })).toBe(128000 * CHARS_PER_TOKEN)
    expect(contextCharsForModel({ contextWindow: 1000 })).toBe(2000)
  })

  it('honors an explicit charsPerToken override', () => {
    expect(contextCharsForModel({ contextWindow: 1000, charsPerToken: 4 })).toBe(4000)
    expect(contextCharsForModel({ contextWindow: 1000, charsPerToken: 0 })).toBe(2000)
  })

  it('takes the smaller of maxChars and contextWindow', () => {
    expect(contextCharsForModel({ maxChars: 30000, contextWindow: 8000 })).toBe(
      8000 * CHARS_PER_TOKEN
    )
    expect(contextCharsForModel({ maxChars: 4000, contextWindow: 128000 })).toBe(4000)
    expect(contextCharsForModel({ maxChars: 30000, contextWindow: 8000 }, 5000)).toBe(5000)
  })

  it('falls back to the default when nothing is configured', () => {
    expect(contextCharsForModel({})).toBe(DEFAULT_CONTEXT_CHARS)
    expect(contextCharsForModel(null)).toBe(DEFAULT_CONTEXT_CHARS)
  })
})
