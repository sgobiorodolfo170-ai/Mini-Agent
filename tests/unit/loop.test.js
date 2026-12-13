import { describe, expect, it } from 'vitest'
import { runAgentLoop, safeParseJson } from '../../electron/main/agent/loop'

function toolCall(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

describe('safeParseJson', () => {
  it('returns null on malformed input', () => {
    expect(safeParseJson('{oops')).toBeNull()
    expect(safeParseJson('{"a":1}')).toEqual({ a: 1 })
  })
})

describe('runAgentLoop', () => {
  const echoTool = {
    name: 'echo',
    risk: 'side_effect',
    handler: async (args) => 'echo:' + args.text
  }
  const toolMap = { echo: echoTool }

  it('runs tool calls and finishes when the model stops', async () => {
    const script = [
      { content: '', toolCalls: [toolCall('c1', 'echo', { text: 'hi' })] },
      { content: '完成', toolCalls: [] }
    ]
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      toolMap,
      modelCall: async () => script.shift(),
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async (tool, args) => tool.handler(args)
    })
    expect(result.status).toBe('done')
    expect(result.steps).toBe(2)
    const toolMsg = result.messages.find((m) => m.role === 'tool')
    expect(toolMsg.content).toBe('echo:hi')
    expect(result.messages.at(-1).content).toBe('完成')
  })

  it('feeds denial back as a tool result', async () => {
    const script = [
      { content: '', toolCalls: [toolCall('c1', 'echo', { text: 'x' })] },
      { content: '好的，不执行了', toolCalls: [] }
    ]
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async () => script.shift(),
      decide: async () => ({ allowed: false, confirmedBy: 'denied' }),
      execute: async (tool, args) => tool.handler(args)
    })
    expect(result.messages.find((m) => m.role === 'tool').content).toBe('用户拒绝执行该操作')
  })

  it('reports unknown tools', async () => {
    const script = [
      { content: '', toolCalls: [toolCall('c1', 'nope', {})] },
      { content: '收到', toolCalls: [] }
    ]
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async () => script.shift(),
      execute: async (_tool) => ''
    })
    expect(result.messages.find((m) => m.role === 'tool').content).toContain('未知工具')
  })

  it('stops at max_steps when the model keeps calling tools', async () => {
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      maxSteps: 3,
      modelCall: async () => ({
        content: '',
        toolCalls: [toolCall('c', 'echo', { text: 'loop' })]
      }),
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async (tool, args) => tool.handler(args)
    })
    expect(result.status).toBe('max_steps')
    expect(result.steps).toBe(3)
  })

  it('stops when isStopped turns true', async () => {
    let stopped = false
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async () => ({ content: '', toolCalls: [toolCall('c', 'echo', { text: 'x' })] }),
      isStopped: () => stopped,
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async (tool) => {
        stopped = true
        return tool.handler({ text: 'x' })
      }
    })
    expect(result.status).toBe('stopped')
  })

  it('exposes phase and step before a model call can hang', async () => {
    const heartbeats = []
    const checkpoints = []
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async (_msgs, context) => {
        expect(heartbeats.at(-1)).toMatchObject({
          phase: 'model_call',
          step: 1,
          stepsUsed: 1
        })
        expect(context).toMatchObject({ phase: 'model_call', step: 1, stepsUsed: 1 })
        return { content: '完成', toolCalls: [] }
      },
      onHeartbeat: (snapshot) => heartbeats.push(snapshot),
      onCheckpoint: (snapshot) => checkpoints.push(snapshot)
    })
    expect(result.status).toBe('done')
    expect(checkpoints[0]).toMatchObject({ phase: 'before_model', step: 1, stepsUsed: 1 })
    expect(heartbeats.map((entry) => entry.phase)).toEqual([
      'before_model',
      'model_call',
      'model_done'
    ])
  })

  it('captures tool execution failures', async () => {
    const script = [
      { content: '', toolCalls: [toolCall('c1', 'echo', {})] },
      { content: '好', toolCalls: [] }
    ]
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async () => script.shift(),
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async () => {
        throw new Error('disk full')
      }
    })
    expect(result.messages.find((m) => m.role === 'tool').content).toContain('disk full')
  })

  it('marks length truncation and never executes the truncated tool calls', async () => {
    let executed = 0
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async () => ({
        content: '写到一半',
        toolCalls: [toolCall('c1', 'echo', { text: 'x' })],
        finishReason: 'length'
      }),
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async () => {
        executed += 1
        return 'should-not-run'
      }
    })
    expect(result.status).toBe('truncated')
    expect(result.reason).toBe('output_truncated')
    expect(executed).toBe(0)
    expect(result.messages.find((m) => m.role === 'tool').content).toContain('未执行')
  })

  it('does not execute tool calls when content is filtered', async () => {
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async () => ({
        content: '',
        toolCalls: [toolCall('c1', 'echo', { text: 'x' })],
        finishReason: 'content_filter'
      }),
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async () => 'should-not-run'
    })
    expect(result.status).toBe('error')
    expect(result.reason).toBe('content_filtered')
  })

  it('keeps a vision tool image as a follow-up user message', async () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    let calls = 0
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      supportsVision: true,
      modelCall: async () => {
        calls += 1
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [toolCall('c1', 'echo', { text: 'shot' })],
            finishReason: 'tool_calls'
          }
        }
        return { content: '完成', toolCalls: [], finishReason: 'stop' }
      },
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async () => ({
        content: [{ type: 'text', text: '截图 10×10' }, image]
      })
    })
    const toolMessage = result.messages.find((m) => m.role === 'tool')
    expect(toolMessage.content).toBe('截图 10×10')
    const visual = result.messages.find((m) => m.role === 'user' && Array.isArray(m.content))
    expect(visual.content.some((part) => part.type === 'image_url')).toBe(true)
  })

  it('keeps head and tail when a tool result is oversized', async () => {
    let calls = 0
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      modelCall: async () => {
        calls += 1
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [toolCall('c1', 'echo', { text: 'big' })],
            finishReason: 'tool_calls'
          }
        }
        return { content: '完成', toolCalls: [], finishReason: 'stop' }
      },
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async () => `HEAD${'x'.repeat(30000)}TAIL`
    })
    const toolMessage = result.messages.find((m) => m.role === 'tool')
    expect(toolMessage.content.startsWith('HEAD')).toBe(true)
    expect(toolMessage.content.endsWith('TAIL')).toBe(true)
    expect(toolMessage.content).toContain('中间省略')
  })

  it('honors a caller-provided tool output cap', async () => {
    let calls = 0
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      maxToolOutputChars: 1000,
      modelCall: async () => {
        calls += 1
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [toolCall('c1', 'echo', { text: 'big' })],
            finishReason: 'tool_calls'
          }
        }
        return { content: '完成', toolCalls: [], finishReason: 'stop' }
      },
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async () => `HEAD${'x'.repeat(10000)}TAIL`
    })
    const toolMessage = result.messages.find((m) => m.role === 'tool')
    expect(toolMessage.content.length).toBeLessThanOrEqual(1000)
    expect(toolMessage.content.startsWith('HEAD')).toBe(true)
    expect(toolMessage.content.endsWith('TAIL')).toBe(true)
  })

  it('runs consecutive readonly-safe tools in parallel and keeps result order', async () => {
    let active = 0
    let maxActive = 0
    const make = (name, output) => ({
      name,
      risk: 'readonly',
      handler: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active -= 1
        return output
      }
    })
    const parallelMap = {
      read_file: make('read_file', 'A'),
      list_dir: make('list_dir', 'B')
    }
    let calls = 0
    const result = await runAgentLoop({
      messages: [],
      toolMap: parallelMap,
      modelCall: async () => {
        calls += 1
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [toolCall('c1', 'read_file', {}), toolCall('c2', 'list_dir', {})]
          }
        }
        return { content: '完成', toolCalls: [] }
      },
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async (tool) => tool.handler()
    })
    expect(maxActive).toBe(2)
    const toolMessages = result.messages.filter((m) => m.role === 'tool')
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(['c1', 'c2'])
    expect(toolMessages.map((m) => m.content)).toEqual(['A', 'B'])
  })

  it('keeps readonly tools with shared runtime state sequential', async () => {
    let active = 0
    let maxActive = 0
    const sharedTool = {
      name: 'browser_snapshot',
      risk: 'readonly',
      handler: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active -= 1
        return 'snap'
      }
    }
    let calls = 0
    await runAgentLoop({
      messages: [],
      toolMap: { browser_snapshot: sharedTool },
      modelCall: async () => {
        calls += 1
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [
              toolCall('c1', 'browser_snapshot', {}),
              toolCall('c2', 'browser_snapshot', {})
            ]
          }
        }
        return { content: '完成', toolCalls: [] }
      },
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async (tool) => tool.handler()
    })
    expect(maxActive).toBe(1)
  })

  it('drops tool images when the model is not marked as vision capable', async () => {
    let calls = 0
    const result = await runAgentLoop({
      messages: [],
      toolMap,
      supportsVision: false,
      modelCall: async () => {
        calls += 1
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [toolCall('c1', 'echo', { text: 'shot' })],
            finishReason: 'tool_calls'
          }
        }
        return { content: '完成', toolCalls: [], finishReason: 'stop' }
      },
      decide: async () => ({ allowed: true, confirmedBy: 'auto' }),
      execute: async () => ({
        content: [
          { type: 'text', text: '截图 10×10' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
        ]
      })
    })
    expect(result.messages.find((m) => m.role === 'tool').content).toContain('未启用视觉')
    expect(result.messages.some((m) => Array.isArray(m.content))).toBe(false)
  })
})
