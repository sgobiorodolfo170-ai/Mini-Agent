import { describe, expect, it } from 'vitest'
import { evaluateCommandGate } from '../../electron/main/agent/tool-gate'

const parsed = (argv, extra = {}) => ({
  ok: true,
  encoded: false,
  commands: [{ argv }],
  ...extra
})
const policy = (rules = [], defaults = []) => ({ rules, defaults })

describe('evaluateCommandGate', () => {
  it('leaves non-command tools untouched', () => {
    const gate = evaluateCommandGate({ name: 'read_file', riskLevel: 'readonly' })
    expect(gate).toEqual({
      risk: 'readonly',
      policyEval: null,
      policyForcedPrompt: false,
      commandRoute: 'offline',
      forbiddenMessage: null
    })
  })

  it('reports forbidden commands without executing them', () => {
    const gate = evaluateCommandGate({
      name: 'run_command',
      riskLevel: 'side_effect',
      commandPolicy: policy([
        { id: 'no-clean', match: ['git', 'clean'], decision: 'forbidden', justification: '危险' }
      ]),
      parsed: parsed(['git', 'clean'])
    })
    expect(gate.risk).toBe('destructive')
    expect(gate.forbiddenMessage).toBe('命令策略禁止：危险')
    expect(gate.policyEval.decision).toBe('forbidden')
  })

  it('treats encoded payloads as destructive', () => {
    const gate = evaluateCommandGate({
      name: 'run_command',
      riskLevel: 'side_effect',
      commandPolicy: policy(),
      parsed: parsed(['powershell'], { encoded: true })
    })
    expect(gate.risk).toBe('destructive')
  })

  it('forces a prompt for policy-prompt commands', () => {
    const gate = evaluateCommandGate({
      name: 'run_command',
      riskLevel: 'side_effect',
      commandPolicy: policy(
        [],
        [{ id: 'd', match: ['git', 'clean'], decision: 'prompt', justification: '' }]
      ),
      parsed: parsed(['git', 'clean'])
    })
    expect(gate.risk).toBe('destructive')
    expect(gate.policyForcedPrompt).toBe(true)
  })

  it('lowers an allow-listed command only within an executable tier', () => {
    const gate = evaluateCommandGate({
      name: 'run_command',
      riskLevel: 'side_effect',
      commandPolicy: policy([{ id: 'ok', match: ['git', 'status'], decision: 'allow' }]),
      parsed: parsed(['git', 'status'])
    })
    expect(gate.risk).toBe('routine')
  })

  it('fails closed to destructive when the sandbox is expected but unusable', () => {
    const gate = evaluateCommandGate({
      name: 'run_command',
      riskLevel: 'side_effect',
      commandPolicy: policy(),
      parsed: parsed(['git', 'status']),
      sandboxEnabled: true,
      sandboxUsable: false
    })
    expect(gate.risk).toBe('destructive')
  })

  it('routes network-only commands to the net sandbox when usable', () => {
    const gate = evaluateCommandGate({
      name: 'run_command',
      riskLevel: 'destructive',
      commandPolicy: policy(),
      parsed: parsed(['npm', 'install']),
      netEnabled: true,
      netUsable: true,
      networkOnly: true
    })
    expect(gate.commandRoute).toBe('net')
    expect(gate.risk).toBe('side_effect')
  })

  it('keeps a policy-forced prompt destructive even on the net route', () => {
    const gate = evaluateCommandGate({
      name: 'run_command',
      riskLevel: 'side_effect',
      commandPolicy: policy(
        [],
        [{ id: 'd', match: ['npm', 'install'], decision: 'prompt', justification: '' }]
      ),
      parsed: parsed(['npm', 'install']),
      netEnabled: true,
      netUsable: true,
      networkOnly: true
    })
    expect(gate.commandRoute).toBe('net')
    expect(gate.risk).toBe('destructive')
    expect(gate.policyForcedPrompt).toBe(true)
  })
})
