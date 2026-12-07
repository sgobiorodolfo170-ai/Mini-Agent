import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { applyPatch, parsePatch } from '../../electron/main/agent/apply-patch'

let root

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-patch-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function patch(...lines) {
  return ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
}

describe('parsePatch', () => {
  it('parses add/update operations and rejects delete', () => {
    const ops = parsePatch(
      patch('*** Add File: a.txt', '+a', '+b', '*** Update File: b.txt', '@@', ' x', '-y', '+z')
    )
    expect(ops).toHaveLength(2)
    expect(ops[0]).toMatchObject({ type: 'add', path: 'a.txt', content: 'a\nb' })
    expect(ops[1].hunks).toHaveLength(1)
    expect(() => parsePatch(patch('*** Delete File: a.txt'))).toThrow(/暂不支持删除/)
  })
})

describe('applyPatch', () => {
  it('updates a file with exact context and preserves the rest', () => {
    const file = path.join(root, 'a.txt')
    fs.writeFileSync(file, 'one\ntwo\nthree\n')
    const message = applyPatch({
      patch: patch('*** Update File: a.txt', '@@', ' one', '-two', '+TWO', ' three'),
      workingDir: root,
      authorizedDirs: [root]
    })
    expect(fs.readFileSync(file, 'utf8')).toBe('one\nTWO\nthree\n')
    expect(message).toContain('修改 a.txt')
  })

  it('applies multiple files and multiple hunks', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\nb\nc\nd\n')
    const message = applyPatch({
      patch: patch(
        '*** Update File: a.txt',
        '@@',
        ' a',
        '-b',
        '+B',
        '@@',
        ' c',
        '-d',
        '+D',
        '*** Add File: sub/new.txt',
        '+hello'
      ),
      workingDir: root,
      authorizedDirs: [root]
    })
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('a\nB\nc\nD\n')
    expect(fs.readFileSync(path.join(root, 'sub', 'new.txt'), 'utf8')).toBe('hello')
    expect(message).toContain('新增 sub/new.txt')
  })

  it('does not write anything when a later operation fails', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n')
    expect(() =>
      applyPatch({
        patch: patch(
          '*** Add File: created.txt',
          '+should-not-exist',
          '*** Update File: missing.txt',
          '@@',
          '-x',
          '+y'
        ),
        workingDir: root,
        authorizedDirs: [root]
      })
    ).toThrow()
    expect(fs.existsSync(path.join(root, 'created.txt'))).toBe(false)
  })

  it('rejects paths outside the authorized directories and protected metadata', () => {
    expect(() =>
      applyPatch({
        patch: patch('*** Add File: ../escape.txt', '+x'),
        workingDir: root,
        authorizedDirs: [root]
      })
    ).toThrowError(expect.objectContaining({ code: 'NOT_AUTHORIZED' }))

    expect(() =>
      applyPatch({
        patch: patch('*** Add File: .git/config', '+x'),
        workingDir: root,
        authorizedDirs: [root]
      })
    ).toThrowError(expect.objectContaining({ code: 'PROTECTED_PATH' }))
  })

  it('preserves CRLF line endings', () => {
    const file = path.join(root, 'win.txt')
    fs.writeFileSync(file, 'a\r\nb\r\n')
    applyPatch({
      patch: patch('*** Update File: win.txt', '@@', ' a', '-b', '+B'),
      workingDir: root,
      authorizedDirs: [root]
    })
    expect(fs.readFileSync(file, 'utf8')).toBe('a\r\nB\r\n')
  })

  it('fails when the context cannot be located', () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\nb\n')
    expect(() =>
      applyPatch({
        patch: patch('*** Update File: a.txt', '@@', ' nope', '-x', '+y'),
        workingDir: root,
        authorizedDirs: [root]
      })
    ).toThrow(/找不到匹配上下文/)
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('a\nb\n')
  })
})
