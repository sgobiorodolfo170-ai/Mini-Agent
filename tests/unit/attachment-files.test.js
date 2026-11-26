import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const {
  saveAttachment,
  isAttachmentPath,
  cleanupAttachments
} = require('../../electron/main/sys/attachment-files')

let dir

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-attachment-files-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('chat attachment files', () => {
  it('saves a named PNG inside the attachment directory', () => {
    const png = Buffer.from('png')
    const saved = saveAttachment(png, dir)
    expect(saved.name).toMatch(/^截图-.*\.png$/)
    expect(path.dirname(saved.path)).toBe(dir)
    expect(fs.readFileSync(saved.path)).toEqual(png)
    expect(isAttachmentPath(saved.path, dir)).toBe(true)
  })

  it('rejects missing, outside, and non-PNG paths', () => {
    const outside = path.join(dir, '..', `${path.basename(dir)}-outside.png`)
    fs.writeFileSync(outside, 'png')
    const textFile = path.join(dir, 'note.txt')
    fs.writeFileSync(textFile, 'text')
    try {
      expect(isAttachmentPath(path.join(dir, 'missing.png'), dir)).toBe(false)
      expect(isAttachmentPath(outside, dir)).toBe(false)
      expect(isAttachmentPath(textFile, dir)).toBe(false)
      expect(isAttachmentPath(null, dir)).toBe(false)
    } finally {
      fs.rmSync(outside, { force: true })
    }
  })

  it('cleans only stale temporary screenshots', () => {
    const stale = saveAttachment(Buffer.from('old'), dir)
    const fresh = saveAttachment(Buffer.from('new'), dir)
    const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    fs.utimesSync(stale.path, oldTime, oldTime)

    expect(cleanupAttachments(dir)).toBe(1)
    expect(fs.existsSync(stale.path)).toBe(false)
    expect(fs.existsSync(fresh.path)).toBe(true)
  })
})
