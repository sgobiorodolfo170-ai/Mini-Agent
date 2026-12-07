import { afterAll, describe, expect, it } from 'vitest'
import { parsePowerShell, stop } from '../../electron/main/agent/command-parser'

afterAll(() => stop())

const winOnly = process.platform === 'win32' ? it : it.skip

describe('PowerShell command parser', () => {
  winOnly('parses a simple command and pipeline into argv', async () => {
    const result = await parsePowerShell('Get-ChildItem | Select-Object Name')
    expect(result.ok).toBe(true)
    expect(result.source).toBe('ast')
    const heads = result.commands.map((command) => String(command.argv[0]).toLowerCase())
    expect(heads).toContain('get-childitem')
    expect(heads).toContain('select-object')
  })

  winOnly('expands powershell -Command wrappers', async () => {
    const result = await parsePowerShell('powershell -NoProfile -Command "Get-ChildItem"')
    expect(result.ok).toBe(true)
    const heads = result.commands.map((command) => String(command.argv[0]).toLowerCase())
    expect(heads).toContain('powershell')
    expect(heads).toContain('get-childitem')
  })

  winOnly('decodes -EncodedCommand and parses the inner command', async () => {
    const encoded = Buffer.from('Get-ChildItem', 'utf16le').toString('base64')
    const result = await parsePowerShell(`powershell -EncodedCommand ${encoded}`)
    expect(result.encoded).toBe(true)
    expect(result.ok).toBe(true)
    const heads = result.commands.map((command) => String(command.argv[0]).toLowerCase())
    expect(heads).toContain('get-childitem')
  })

  winOnly('returns ok:false for malformed input so callers fall back', async () => {
    const result = await parsePowerShell('if (')
    expect(result.ok).toBe(false)
  })

  winOnly('marks unparsable wrapper inner commands as fallback', async () => {
    const result = await parsePowerShell('powershell -Command "if ("')
    expect(result.ok).toBe(false)
    expect(result.commands.some((command) => command.parseError)).toBe(true)
  })

  winOnly('returns ok:false for an empty command', async () => {
    const result = await parsePowerShell('   ')
    expect(result.ok).toBe(false)
    expect(result.source).toBe('none')
  })
})
