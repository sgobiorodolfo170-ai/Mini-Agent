import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  assertAllowed,
  classifyCommand,
  isPathAllowed,
  isPathInside,
  readFileAllowed,
  writeFileAllowed,
  updateFileAllowed
} from '../../electron/main/agent/guard'

let tempDir
let root
let outside

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-guard-'))
  root = path.join(tempDir, 'allowed')
  outside = path.join(tempDir, 'outside')
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(root, 'sub', 'file.txt'), 'ok')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('isPathInside / isPathAllowed', () => {
  it('allows descendants, normalized in-root traversal and the root itself', () => {
    expect(isPathInside(root, path.join(root, 'sub', 'file.txt'))).toBe(true)
    expect(isPathInside(root, path.join(root, 'sub', '..', 'sub', 'file.txt'))).toBe(true)
    expect(isPathInside(root, root + path.sep)).toBe(true)
    expect(isPathInside(root, path.join(root, '..cache', 'file.txt'))).toBe(true)
    expect(isPathAllowed([root], path.join(root, 'file.txt'))).toBe(true)
  })

  it('rejects siblings, parents, traversal escapes and lookalike names', () => {
    expect(isPathInside(root, path.join(tempDir, 'allowed2', 'file.txt'))).toBe(false)
    expect(isPathInside(root, outside)).toBe(false)
    expect(isPathInside(root, path.join(root, '..', 'outside', 'secret.txt'))).toBe(false)
    expect(isPathInside(root, path.dirname(root))).toBe(false)
  })

  it('preserves Windows case-insensitive comparisons', () => {
    expect(isPathInside(root, path.join(root.toUpperCase(), 'SUB', 'FILE.TXT'))).toBe(
      process.platform === 'win32'
    )
  })

  it('safely resolves nonexistent write targets through their existing parent', () => {
    expect(isPathInside(root, path.join(root, 'new', 'deep', 'file.txt'))).toBe(true)
    expect(isPathInside(root, path.join(outside, 'new', 'file.txt'))).toBe(false)
    expect(isPathInside(root, path.join(root, '..', 'outside', 'new', 'file.txt'))).toBe(false)
  })

  it('rejects junction escapes but allows junctions that stay inside', () => {
    const escape = path.join(root, 'escape')
    const inside = path.join(root, 'inside-link')
    fs.symlinkSync(outside, escape, process.platform === 'win32' ? 'junction' : 'dir')
    fs.symlinkSync(
      path.join(root, 'sub'),
      inside,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    expect(isPathInside(root, path.join(escape, 'secret.txt'))).toBe(false)
    expect(isPathInside(root, path.join(escape, 'new', 'file.txt'))).toBe(false)
    expect(isPathInside(root, inside)).toBe(true)
    expect(isPathInside(root, path.join(inside, 'file.txt'))).toBe(true)
  })

  it('allows access through an authorized root that is itself a junction', () => {
    const rootLink = path.join(tempDir, 'allowed-link')
    fs.symlinkSync(root, rootLink, process.platform === 'win32' ? 'junction' : 'dir')
    expect(isPathInside(rootLink, rootLink)).toBe(true)
    expect(isPathInside(rootLink, path.join(rootLink, 'sub', 'file.txt'))).toBe(true)
    expect(isPathInside(rootLink, path.join(rootLink, '..', 'outside', 'secret.txt'))).toBe(false)
  })

  it('fails closed for dangling links, invalid input and empty authorization', () => {
    const dangling = path.join(root, 'dangling')
    fs.symlinkSync(
      path.join(tempDir, 'missing'),
      dangling,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    expect(isPathInside(root, path.join(dangling, 'file.txt'))).toBe(false)
    expect(isPathAllowed([], root)).toBe(false)
    expect(isPathAllowed(null, root)).toBe(false)
    expect(isPathAllowed([null, ''], root)).toBe(false)
    expect(isPathInside(root, null)).toBe(false)
    expect(isPathInside(root, '')).toBe(false)
  })

  it('assertAllowed throws NOT_AUTHORIZED', () => {
    expect(() => assertAllowed([root], path.join(outside, 'secret.txt'))).toThrowError(/授权目录/)
    try {
      assertAllowed([root], path.join(outside, 'secret.txt'))
    } catch (e) {
      expect(e.code).toBe('NOT_AUTHORIZED')
    }
  })
})

describe('handle-based file I/O', () => {
  // guard 内部用的是 realpathSync.native 归一后的路径；CI runner 的 TEMP 会带 \\?\ 前缀/短名形态，
  // 字符串比较永远对不上，mock 就不会触发换链。按真实路径身份（realpath）比较，跨环境稳定。
  function sameRealPath(a, b) {
    const strip = (x) =>
      path
        .resolve(x)
        .replace(/^\\\\\?\\/, '')
        .toLowerCase()
    if (strip(a) === strip(b)) return true
    try {
      // 目标可能尚不存在（创建型写入）：父目录双方都过 realpathSync.native 归一后比较，
      // 免受 CI 上 \\?\ 前缀/大小写/短名形态差异影响
      return (
        strip(fs.realpathSync.native(path.dirname(a))) ===
          strip(fs.realpathSync.native(path.dirname(b))) &&
        path.basename(a).toLowerCase() === path.basename(b).toLowerCase()
      )
    } catch {
      return false
    }
  }

  function swapBeforeOpen(target, replacement) {
    const originalOpen = fs.openSync
    let swapped = false
    vi.spyOn(fs, 'openSync').mockImplementation((p, ...args) => {
      if (!swapped && sameRealPath(p, target)) {
        swapped = true
        fs.rmSync(target, { recursive: true, force: true })
        fs.symlinkSync(
          replacement,
          target,
          fs.statSync(replacement).isDirectory()
            ? process.platform === 'win32'
              ? 'junction'
              : 'dir'
            : 'file'
        )
      }
      return originalOpen(p, ...args)
    })
    return () => swapped
  }

  it('keeps normal writes and edits on one verified handle', () => {
    const p = path.join(root, 'safe.txt')
    writeFileAllowed([root], p, 'alpha beta alpha')
    expect(readFileAllowed([root], p).toString()).toBe('alpha beta alpha')
    expect(updateFileAllowed([root], p, (s) => s.replace('beta', 'BETA'))).toBe('alpha BETA alpha')
    expect(fs.readFileSync(p, 'utf8')).toBe('alpha BETA alpha')
  })

  it('allows an authorized root that is itself a symlink', () => {
    const rootLink = path.join(tempDir, 'allowed-link')
    fs.symlinkSync(root, rootLink, process.platform === 'win32' ? 'junction' : 'dir')
    const p = path.join(rootLink, 'sub', 'file.txt')
    expect(readFileAllowed([rootLink], p).toString()).toBe('ok')
    writeFileAllowed([rootLink], path.join(rootLink, 'new.txt'), 'new')
    expect(fs.readFileSync(path.join(root, 'new.txt'), 'utf8')).toBe('new')
  })

  it('rejects a file swapped to an outside symlink between validation and open', () => {
    const p = path.join(root, 'sub', 'file.txt')
    const didSwap = swapBeforeOpen(p, path.join(outside, 'secret.txt'))
    expect(() => readFileAllowed([root], p)).toThrowError(
      expect.objectContaining({ code: 'PATH_CHANGED' })
    )
    expect(didSwap()).toBe(true)
  })

  it('does not truncate an outside file swapped in before a write', () => {
    const p = path.join(root, 'sub', 'file.txt')
    const secret = path.join(outside, 'secret.txt')
    const didSwap = swapBeforeOpen(p, secret)
    expect(() => writeFileAllowed([root], p, 'attacker')).toThrowError(
      expect.objectContaining({ code: 'PATH_CHANGED' })
    )
    expect(didSwap()).toBe(true)
    expect(fs.readFileSync(secret, 'utf8')).toBe('secret')
  })

  it('rejects a parent directory swapped to an outside junction before open', () => {
    const parent = path.join(root, 'sub')
    const p = path.join(parent, 'file.txt')
    fs.writeFileSync(path.join(outside, 'file.txt'), 'outside')
    const originalOpen = fs.openSync
    let swapped = false
    vi.spyOn(fs, 'openSync').mockImplementation((candidate, ...args) => {
      if (!swapped && sameRealPath(candidate, p)) {
        swapped = true
        fs.renameSync(parent, path.join(root, 'sub-original'))
        fs.symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir')
      }
      return originalOpen(candidate, ...args)
    })
    expect(() => readFileAllowed([root], p)).toThrowError(
      expect.objectContaining({ code: 'PATH_CHANGED' })
    )
    expect(swapped).toBe(true)
  })

  it('uses exclusive creation so a swapped-in symlink cannot be followed', () => {
    const p = path.join(root, 'new.txt')
    const secret = path.join(outside, 'secret.txt')
    const originalOpen = fs.openSync
    let swapped = false
    vi.spyOn(fs, 'openSync').mockImplementation((candidate, ...args) => {
      if (!swapped && sameRealPath(candidate, p)) {
        swapped = true
        fs.symlinkSync(secret, p)
      }
      return originalOpen(candidate, ...args)
    })
    expect(() => writeFileAllowed([root], p, 'attacker')).toThrowError(
      expect.objectContaining({ code: 'EEXIST' })
    )
    expect(swapped).toBe(true)
    expect(fs.readFileSync(secret, 'utf8')).toBe('secret')
  })

  it('rechecks the handle before edit write-back if the path is swapped', () => {
    const p = path.join(root, 'sub', 'file.txt')
    const secret = path.join(outside, 'secret.txt')
    const originalRead = fs.readFileSync
    let swapped = false
    vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
      const data = originalRead(...args)
      if (!swapped && typeof args[0] === 'number') {
        swapped = true
        fs.rmSync(p)
        fs.symlinkSync(secret, p)
      }
      return data
    })
    expect(() => updateFileAllowed([root], p, (s) => s.replace('ok', 'attacker'))).toThrowError(
      expect.objectContaining({ code: 'PATH_CHANGED' })
    )
    expect(swapped).toBe(true)
    expect(fs.readFileSync(secret, 'utf8')).toBe('secret')
  })

  it('does not yield to queued link swaps during a guarded read', async () => {
    const p = path.join(root, 'sub', 'file.txt')
    const attack = Promise.resolve().then(() => {
      fs.rmSync(p)
      fs.symlinkSync(path.join(outside, 'secret.txt'), p)
    })
    const result = readFileAllowed([root], p)
    await attack
    expect(result.toString()).toBe('ok')
    expect(() => readFileAllowed([root], p)).toThrowError(
      expect.objectContaining({ code: 'NOT_AUTHORIZED' })
    )
  })
})

describe('workspace metadata write protection', () => {
  it('blocks writes to .git/.agents/.codex/.aws but keeps reads working', () => {
    fs.mkdirSync(path.join(root, '.git'))
    fs.writeFileSync(path.join(root, '.git', 'config'), 'original')
    expect(() =>
      writeFileAllowed([root], path.join(root, '.git', 'config'), 'tampered')
    ).toThrowError(expect.objectContaining({ code: 'PROTECTED_PATH' }))
    expect(readFileAllowed([root], path.join(root, '.git', 'config')).toString()).toBe('original')

    for (const name of ['.agents', '.codex', '.aws']) {
      expect(() => writeFileAllowed([root], path.join(root, 'sub', name, 'x'), 'x')).toThrowError(
        expect.objectContaining({ code: 'PROTECTED_PATH' })
      )
    }
  })

  it('blocks edits to protected metadata and keeps lookalike names writable', () => {
    const p = path.join(root, '.git', 'config')
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, 'original')
    expect(() => updateFileAllowed([root], p, (s) => s + '!')).toThrowError(
      expect.objectContaining({ code: 'PROTECTED_PATH' })
    )
    expect(fs.readFileSync(p, 'utf8')).toBe('original')

    expect(() => writeFileAllowed([root], path.join(root, '.gitignore'), 'ok')).not.toThrow()
    expect(() => writeFileAllowed([root], path.join(root, '.gitkeep'), 'ok')).not.toThrow()
  })
})

describe('classifyCommand', () => {
  it('flags destructive commands', () => {
    expect(classifyCommand('format C:').destructive).toBe(true)
    expect(classifyCommand('Remove-Item C:\\x -Recurse -Force').destructive).toBe(true)
    expect(classifyCommand('del /f /s /q C:\\x').destructive).toBe(true)
    expect(classifyCommand('diskpart').destructive).toBe(true)
    expect(classifyCommand('shutdown /s').destructive).toBe(true)
  })

  // 落地方案 §5.5：按类别扩充的保守黑名单，每类都应有命中用例。
  it('flags deletion of files and directories (PowerShell + CMD aliases)', () => {
    for (const cmd of [
      'Remove-Item x',
      'Remove-Item x -Recurse',
      'rm x',
      'rmdir x',
      'rd /s /q x',
      'del x',
      'erase x',
      'ri x',
      'Remove-ItemProperty x',
      'Clear-Content a.txt',
      'Clear-Item x',
      'Clear-RecycleBin'
    ]) {
      expect(classifyCommand(cmd).destructive).toBe(true)
    }
  })

  it('flags git subcommands that lose changes', () => {
    for (const cmd of [
      'git clean -fdx',
      'git rm foo.txt',
      'git reset --hard HEAD~1',
      'git push --force origin main',
      'git push -f origin main',
      'git checkout -- src/a.js',
      'git checkout .',
      'git restore src/a.js',
      'git switch main --discard-changes',
      'git stash drop',
      'git stash clear',
      'git branch -d topic',
      'git branch -D topic',
      'git worktree remove ../wt'
    ]) {
      expect(classifyCommand(cmd).destructive).toBe(true)
    }
  })

  it('flags system, disk, registry, service, account and uninstall commands', () => {
    for (const cmd of [
      'format D:',
      'Format-Volume -DriveLetter D',
      'Format-HardDisk 0',
      'Clear-Disk 1',
      'Initialize-Disk 2',
      'Remove-Partition 3',
      'Remove-Volume X',
      'cipher /w:C:',
      'cleanmgr',
      'bcdedit /set boottimeout 5',
      'Stop-Computer',
      'Restart-Computer',
      'robocopy a b /MIR',
      'robocopy a b /PURGE',
      'reg delete HKLM\\Software\\X',
      'sc delete mysrv',
      'Remove-Service mysrv',
      'net user alice /delete',
      'wevtutil cl System',
      'vssadmin delete shadows /all',
      'wbadmin delete catalog',
      'winget uninstall app',
      'npm uninstall pkg',
      'npm rm pkg',
      'pip uninstall pkg'
    ]) {
      expect(classifyCommand(cmd).destructive).toBe(true)
    }
  })

  it('flags .NET deletes and undecodable execution payloads', () => {
    for (const cmd of [
      '[System.IO.Directory]::Delete("C:\\x")',
      '[System.IO.File]::Delete("C:\\x")',
      '$x.Delete()',
      'powershell -Enc AAAA',
      'powershell.exe -EncodedCommand AAAA',
      'pwsh -e AAAA',
      'Invoke-Expression $c',
      'iex $c',
      '[Convert]::FromBase64String($b)',
      '[scriptblock]::Create($c)',
      '(New-Object Net.WebClient).DownloadString("http://x/")'
    ]) {
      expect(classifyCommand(cmd).destructive).toBe(true)
    }
  })

  it('passes normal commands', () => {
    for (const cmd of [
      'Get-ChildItem C:\\data',
      'Get-Content notes.txt',
      'node script.js',
      'git push origin main',
      'git checkout -b feat',
      'git commit -m "feat: update"',
      'git stash',
      'git branch',
      'git reset --soft HEAD~1',
      'npm install',
      'npm run dev',
      'Set-Content a.txt x',
      'Copy-Item a b',
      'python -c "print(1)"'
    ]) {
      expect(classifyCommand(cmd).destructive).toBe(false)
    }
  })
})
