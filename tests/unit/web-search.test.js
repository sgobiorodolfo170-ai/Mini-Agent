import { describe, expect, it } from 'vitest'
import { webSearch } from '../../electron/main/agent/web-search'

function responsesBody(json) {
  return {
    ok: true,
    status: 200,
    json: async () => json,
    text: async () => ''
  }
}

const baseArgs = {
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  model: 'gpt-4.1'
}

describe('webSearch uses the Responses built-in web_search tool', () => {
  it('posts the query to /responses with the web_search tool', async () => {
    let captured = null
    const fetchImpl = async (url, init) => {
      captured = { url, init, body: JSON.parse(init.body) }
      return responsesBody({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '北京今天晴。' }] }]
      })
    }
    const out = await webSearch({ ...baseArgs, query: ' 北京天气 ', fetchImpl })
    expect(captured.url).toBe('https://api.example.com/v1/responses')
    expect(captured.init.headers.Authorization).toBe('Bearer sk-test')
    expect(captured.body.model).toBe('gpt-4.1')
    expect(captured.body.stream).toBe(false)
    expect(captured.body.tools).toEqual([{ type: 'web_search' }])
    expect(captured.body.input[0].content).toContain('北京天气')
    expect(out).toBe('北京今天晴。')
  })

  it('appends deduplicated url citations as sources', async () => {
    const fetchImpl = async () =>
      responsesBody({
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: '结论 A[1]。',
                annotations: [
                  { type: 'url_citation', url: 'https://a.example/x', title: '站点 A' },
                  { type: 'url_citation', url: 'https://a.example/x', title: '站点 A' }
                ]
              },
              {
                type: 'output_text',
                text: '结论 B[2]。',
                annotations: [{ type: 'url_citation', url: 'https://b.example/y', title: '站点 B' }]
              }
            ]
          }
        ]
      })
    const out = await webSearch({ ...baseArgs, query: 'q', fetchImpl })
    expect(out).toContain('结论 A[1]。\n结论 B[2]。')
    expect(out).toContain('1. 站点 A - https://a.example/x')
    expect(out).toContain('2. 站点 B - https://b.example/y')
    expect(out.match(/a\.example/g)).toHaveLength(1)
  })

  it('falls back to the top-level output_text field', async () => {
    const fetchImpl = async () => responsesBody({ status: 'completed', output_text: '纯文本答案' })
    expect(await webSearch({ ...baseArgs, query: 'q', fetchImpl })).toBe('纯文本答案')
  })

  it('rejects an empty query', async () => {
    await expect(webSearch({ ...baseArgs, query: '  ' })).rejects.toMatchObject({
      code: 'INVALID_QUERY'
    })
  })

  it('surfaces HTTP errors with status and kind', async () => {
    const fetchImpl = async () => ({
      ok: false,
      status: 429,
      text: async () => 'rate limited'
    })
    await expect(webSearch({ ...baseArgs, query: 'q', fetchImpl })).rejects.toMatchObject({
      code: 'SEARCH_HTTP_ERROR',
      kind: 'rate_limited',
      status: 429
    })
  })

  it('rejects an unparsable body', async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('bad json')
      }
    })
    await expect(webSearch({ ...baseArgs, query: 'q', fetchImpl })).rejects.toMatchObject({
      code: 'SEARCH_BAD_JSON'
    })
  })

  it('reports a failed response body', async () => {
    const fetchImpl = async () =>
      responsesBody({ status: 'failed', error: { message: 'model overloaded' } })
    await expect(webSearch({ ...baseArgs, query: 'q', fetchImpl })).rejects.toMatchObject({
      code: 'SEARCH_FAILED'
    })
  })

  it('rejects an empty result when the model did not search', async () => {
    const fetchImpl = async () => responsesBody({ status: 'completed', output: [] })
    await expect(webSearch({ ...baseArgs, query: 'q', fetchImpl })).rejects.toMatchObject({
      code: 'EMPTY_SEARCH_RESULT'
    })
  })

  it('maps timeouts to SEARCH_TIMEOUT', async () => {
    const fetchImpl = async () => {
      const e = new Error('timed out')
      e.name = 'TimeoutError'
      throw e
    }
    await expect(
      webSearch({ ...baseArgs, query: 'q', fetchImpl, timeoutMs: 1234 })
    ).rejects.toMatchObject({
      code: 'SEARCH_TIMEOUT',
      kind: 'timeout',
      timeoutMs: 1234
    })
  })

  it('requires a model', async () => {
    await expect(webSearch({ ...baseArgs, model: '', query: 'q' })).rejects.toMatchObject({
      code: 'NO_MODEL'
    })
  })
})
