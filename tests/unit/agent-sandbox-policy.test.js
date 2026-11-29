// 命令沙箱阶段 0：环境白名单与出界预判的纯函数用例
// （docs/项目沙箱机制引入方案-2026-11-28.md §3.1 env.js / §3.3 policy.js，D1–D7 已拍板）。
import { describe, expect, it } from 'vitest'
import { sanitizeChildEnv } from '../../electron/main/agent/sandbox/env'
import { outboundReason } from '../../electron/main/agent/sandbox/policy'
import { escalateRisk } from '../../electron/main/agent/guard'

const DIRS = ['D:\\proj\\repo']

describe('sanitizeChildEnv（子进程环境白名单）', () => {
  it('保留 PowerShell 与开发命令所需的基础变量', () => {
    const env = sanitizeChildEnv({
      Path: 'C:\\bin',
      PSModulePath: 'C:\\mods',
      TEMP: 'C:\\Users\\t',
      USERPROFILE: 'C:\\Users\\me',
      APPDATA: 'C:\\Users\\me\\AppData\\Roaming'
    })
    expect(Object.keys(env).sort()).toEqual([
      'APPDATA',
      'PSModulePath',
      'Path',
      'TEMP',
      'USERPROFILE'
    ])
  })

  it('丢弃非白名单变量与敏感命名变量', () => {
    const env = sanitizeChildEnv({
      OPENAI_API_KEY: 'sk-x',
      GITHUB_TOKEN: 'ghp_x',
      MY_SECRET: 's',
      FOO_PASSWORD: 'p',
      SOME_CREDENTIAL: 'c',
      SESSION_COOKIE: 'k',
      MY_AUTH_TICKET: 't',
      MINIAGENT_INTERNAL: 'i',
      ZWORK_RUN: 'r',
      RANDOM_VAR: 'v'
    })
    expect(env).toEqual({})
  })

  it('白名单匹配大小写不敏感', () => {
    const env = sanitizeChildEnv({ path: 'p', systemroot: 'C:\\Windows', comspec: 'x' })
    expect(env).toEqual({ path: 'p', systemroot: 'C:\\Windows', comspec: 'x' })
  })

  it('非字符串值与非对象输入不放大也不抛错', () => {
    expect(sanitizeChildEnv({ PATH: 1, TEMP: undefined })).toEqual({})
    expect(sanitizeChildEnv(null)).toEqual({})
  })
})

describe('outboundReason（出界预判）', () => {
  it('联网命令命中 network', () => {
    for (const command of [
      'Invoke-WebRequest https://example.com',
      'iwr https://example.com',
      'Invoke-RestMethod https://api.example.com',
      'irm https://api.example.com',
      'curl -L https://example.com',
      'wget https://example.com/f.zip',
      'Start-BitsTransfer http://example.com/f',
      'npm install lodash',
      'npm i lodash',
      'yarn add react',
      'pnpm install',
      'pip install requests',
      'pip3 install requests',
      'python -m pip install requests',
      'git push origin main',
      'git clone https://example.com/r.git',
      'git fetch --all',
      'git submodule update',
      'gh pr view 12',
      'winget install ripgrep',
      'ssh user@host',
      'scp f.txt user@host:'
    ]) {
      expect(outboundReason(command, DIRS)).toBe('network')
    }
  })

  it('编码载荷与提权命中', () => {
    expect(outboundReason('powershell -EncodedCommand AAAA1234', DIRS)).toBe('encoded')
    expect(outboundReason('powershell -enc AAAA1234', DIRS)).toBe('encoded')
    expect(outboundReason('Write-Output x -enc AAAABBBB', DIRS)).toBe('encoded')
    expect(outboundReason('Start-Process notepad -Verb RunAs', DIRS)).toBe('elevation')
    expect(outboundReason('runas /user:admin cmd', DIRS)).toBe('elevation')
  })

  it('写语义 + 授权目录外路径命中 write-outside；目录内或相对路径不命中', () => {
    expect(outboundReason('Set-Content C:\\Windows\\temp\\x.txt v', DIRS)).toBe('write-outside')
    expect(outboundReason('Copy-Item D:\\proj\\repo\\a C:\\Users\\me\\b', DIRS)).toBe(
      'write-outside'
    )
    expect(outboundReason('Get-Process > C:\\temp\\p.txt', DIRS)).toBe('write-outside')
    expect(outboundReason('Copy-Item \\\\server\\share\\a C:\\x', DIRS)).toBe('write-outside')
    expect(outboundReason('Out-File D:\\proj\\repo\\out.txt', DIRS)).toBeNull()
    expect(outboundReason('Set-Content .\\rel.txt v', DIRS)).toBeNull()
    // 正斜杠写法按同一归一化规则判定
    expect(outboundReason('New-Item D:/proj/repo/sub', DIRS)).toBeNull()
  })

  it('只读命令不命中（沙箱不限读，与引入方案 §2 非目标一致）', () => {
    expect(
      outboundReason('Get-Content C:\\Windows\\System32\\drivers\\etc\\hosts', DIRS)
    ).toBeNull()
    expect(outboundReason('git -C C:\\other\\repo status', DIRS)).toBeNull()
  })

  it('普通开发命令不命中', () => {
    for (const command of [
      'Write-Output ok',
      'Get-ChildItem',
      'git status',
      'git commit -m "feat: update"',
      'npm run build',
      'node -e "console.log(1)"',
      'python -c "print(1)"'
    ]) {
      expect(outboundReason(command, DIRS)).toBeNull()
    }
  })

  it('无授权目录上下文时跳过目录外判定；联网/提权/编码不受影响', () => {
    expect(outboundReason('Set-Content C:\\other\\x.txt v')).toBeNull()
    expect(outboundReason('Set-Content C:\\other\\x.txt v', [])).toBeNull()
    expect(outboundReason('curl https://example.com')).toBe('network')
    expect(outboundReason('Start-Process x -Verb RunAs')).toBe('elevation')
  })
})

describe('escalateRisk × 出界预判（guard 集成）', () => {
  it('破坏性黑名单优先；出界命令与普通命令分档正确', () => {
    expect(escalateRisk('run_command', { command: 'Remove-Item x' }, 'side_effect', DIRS)).toBe(
      'destructive'
    )
    expect(escalateRisk('run_command', { command: 'git push' }, 'side_effect', DIRS)).toBe(
      'destructive'
    )
    expect(
      escalateRisk(
        'run_command',
        { command: 'Set-Content C:\\Windows\\t\\x v' },
        'side_effect',
        DIRS
      )
    ).toBe('destructive')
    expect(escalateRisk('run_command', { command: 'Write-Output ok' }, 'side_effect', DIRS)).toBe(
      'side_effect'
    )
    expect(escalateRisk('run_command', { command: 'npm run build' }, 'side_effect', DIRS)).toBe(
      'side_effect'
    )
  })

  it('非命令工具不受出界预判影响', () => {
    expect(escalateRisk('write_file', { path: 'C:\\a' }, 'routine', DIRS)).toBe('routine')
    expect(escalateRisk('list_dir', { path: 'C:\\a' }, 'readonly', DIRS)).toBe('readonly')
  })
})
