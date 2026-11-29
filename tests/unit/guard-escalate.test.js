import { describe, expect, it } from 'vitest'
import { escalateRisk, redactToolArgs } from '../../electron/main/agent/guard'

describe('escalateRisk', () => {
  it('upgrades run_command to destructive on dangerous commands', () => {
    expect(escalateRisk('run_command', { command: 'format C:' }, 'side_effect')).toBe('destructive')
    expect(
      escalateRisk('run_command', { command: 'Remove-Item x -Recurse -Force' }, 'side_effect')
    ).toBe('destructive')
    expect(escalateRisk('run_command', { command: 'git reset --hard' }, 'side_effect')).toBe(
      'destructive'
    )
    expect(escalateRisk('run_command', { command: 'Remove-Item x' }, 'side_effect')).toBe(
      'destructive'
    )
  })

  it('keeps side_effect for harmless commands', () => {
    for (const command of [
      'Get-ChildItem C:\\x',
      'git commit -m "feat: update"',
      'Set-Content a.txt x',
      'python -c "print(1)"'
    ]) {
      expect(escalateRisk('run_command', { command }, 'side_effect')).toBe('side_effect')
    }
  })

  it('阶段 0 出界预判：联网命令升到 destructive（完全访问也要确认）', () => {
    for (const command of ['git push origin main', 'npm install', 'curl https://example.com']) {
      expect(escalateRisk('run_command', { command }, 'side_effect')).toBe('destructive')
    }
    // 写授权目录外（带目录上下文的完整调用形态）
    expect(
      escalateRisk(
        'run_command',
        { command: 'Set-Content C:\\Windows\\temp\\x.txt v' },
        'side_effect',
        ['D:\\proj']
      )
    ).toBe('destructive')
    // 无目录上下文时只跳过目录外判定，联网/提权/编码不受影响
    expect(
      escalateRisk('run_command', { command: 'Set-Content C:\\other\\x.txt v' }, 'side_effect')
    ).toBe('side_effect')
  })

  it('passes through other tools untouched', () => {
    expect(escalateRisk('write_file', { path: 'C:\\a' }, 'side_effect')).toBe('side_effect')
    expect(escalateRisk('list_dir', { path: 'C:\\a' }, 'readonly')).toBe('readonly')
  })
})

describe('redactToolArgs', () => {
  it('removes browser input text and URL query secrets before audit', () => {
    expect(redactToolArgs('browser_type', { selector: '#password', text: 'super-secret' })).toEqual(
      { selector: '#password', text: '[redacted]' }
    )
    const redacted = redactToolArgs('browser_navigate', {
      url: 'https://example.com/login?token=secret#frag'
    })
    expect(redacted.url).not.toContain('secret')
    expect(redacted.url).not.toContain('frag')
  })

  it('redacts computer input values and keys before approval and audit', () => {
    expect(redactToolArgs('computer_type', { ref: 'e1', value: 'private' })).toEqual({
      ref: 'e1',
      value: '[redacted]'
    })
    expect(redactToolArgs('computer_key', { keys: 'private', processId: 42 })).toEqual({
      keys: '[redacted]',
      processId: 42
    })
    expect(
      redactToolArgs('computer_input', { type: 'insertText', text: 'private', key: 'private' })
    ).toEqual({ type: 'insertText', text: '[redacted]', key: '[redacted]' })
  })

  it('redacts common secret fields without mutating the original args', () => {
    const args = { apiKey: 'key', nested: { password: 'pass' }, safe: 'ok' }
    const redacted = redactToolArgs('custom', args)
    expect(redacted.apiKey).toBe('[redacted]')
    expect(redacted.nested).toEqual({ password: '[redacted]' })
    expect(args.apiKey).toBe('key')
  })
})
