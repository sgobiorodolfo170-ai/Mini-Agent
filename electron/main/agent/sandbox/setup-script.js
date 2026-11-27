// 命令沙箱 · 阶段 1：提权安装脚本（PowerShell 5.1 兼容）。
// 由 setup.js 写入 userData/sandbox/setup.ps1 后以 UAC 提权运行（用户在弹窗中确认）。
// 幂等：组/账号/防火墙规则/交换目录/helper 均为 ensure 语义；账号已存在且密码文件
// 仍可解密时沿用密码（不重置）；停用不回滚（账号与规则保留，见引入方案 §3.4）。
// 结果写 <DataDir>/setup-result.json：{ ok, steps[], error?, account, swapDir }。
const SETUP_SCRIPT = `
param(
  [Parameter(Mandatory = $true)][string]$DataDir,
  [Parameter(Mandatory = $true)][string]$AppUser,
  [string]$Account = 'MiniAgentSandbox',
  [string]$Group = 'MiniAgentSandboxUsers',
  [string]$SwapDir = 'C:\\ProgramData\\MiniAgentSandbox',
  [Parameter(Mandatory = $true)][string]$HelperSource,
  [Parameter(Mandatory = $true)][string]$HelperOut
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$steps = New-Object System.Collections.ArrayList
function Write-Result([bool]$Ok, [string]$Error, $Steps) {
  @{ ok = $Ok; error = $Error; steps = $Steps; account = $Account; swapDir = $SwapDir } |
    ConvertTo-Json -Compress |
    Set-Content -Encoding UTF8 (Join-Path $DataDir 'setup-result.json')
}

function New-RandomPassword {
  $set = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
  $bytes = New-Object byte[] 40
  $rng.GetBytes($bytes)
  -join ($bytes | ForEach-Object { $set[$_ % $set.Length] })
}

try {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

  # 1) 账号组
  if (-not (Get-LocalGroup -Name $Group -ErrorAction SilentlyContinue)) {
    New-LocalGroup -Name $Group -Description 'Mini-Agent sandbox accounts' | Out-Null
    [void]$steps.Add('create-group')
  }

  # 2) 沙箱账号：已存在且密码文件可解密 → 沿用；否则创建/重置并重写密码文件
  $pwFile = Join-Path $DataDir 'offline.password'
  $user = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
  $keep = $false
  if ($user -and (Test-Path $pwFile)) {
    try {
      $existing = [Convert]::FromBase64String((Get-Content $pwFile -Raw).Trim())
      $null = [Security.Cryptography.ProtectedData]::Unprotect($existing, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      $keep = $true
    } catch { $keep = $false }
  }
  if ($keep) {
    [void]$steps.Add('keep-account')
  } else {
    $password = New-RandomPassword
    if ($user) {
      Set-LocalUser -Name $Account -Password (ConvertTo-SecureString $password -AsPlainText -Force)
      [void]$steps.Add('reset-account')
    } else {
      New-LocalUser -Name $Account -Password (ConvertTo-SecureString $password -AsPlainText -Force) -FullName 'Mini-Agent command sandbox (offline)' -Description 'Mini-Agent command sandbox (offline)' -AccountNeverExpires -PasswordNeverExpires | Out-Null
      [void]$steps.Add('create-account')
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes($password)
    $enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [IO.File]::WriteAllText($pwFile, [Convert]::ToBase64String($enc))
  }

  # 3) 组成员：沙箱组 + Users（仅为取得交互登录权，CreateProcessWithLogonW 所需；
  #    写边界由 ACL + 防火墙承担，见引入方案 §3.6 已知边界）
  foreach ($g in @($Group, 'Users')) {
    try { Add-LocalGroupMember -Group $g -Member $Account -ErrorAction Stop } catch { }
  }

  # 4) 交换目录（helper 与沙箱账号共享的输出区）：重建显式 ACL；
  #    用 *SID 写法避免非英文系统上的组名本地化问题
  New-Item -ItemType Directory -Force -Path $SwapDir | Out-Null
  icacls $SwapDir /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "$($AppUser):(OI)(CI)F" "$($Account):(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Result $false "icacls swap dir failed ($LASTEXITCODE)" $steps; exit 1 }
  [void]$steps.Add('swap-dir')

  # 5) 防火墙：离线账号出站/入站全禁（按账号 LocalUser 条件匹配；在线账号与域名白名单属阶段 3）
  $sid = ([System.Security.Principal.NTAccount]$Account).Translate([System.Security.Principal.SecurityIdentifier]).Value
  $sddl = "D:(A;;CC;;;$sid)"
  Get-NetFirewallRule -Group 'MiniAgentSandbox' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox offline block-out' -Group 'MiniAgentSandbox' -Direction Outbound -Action Block -Profile Any -Enabled True -LocalUser $sddl | Out-Null
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox offline block-in' -Group 'MiniAgentSandbox' -Direction Inbound -Action Block -Profile Any -Enabled True -LocalUser $sddl | Out-Null
  [void]$steps.Add('firewall')

  # 6) 编译 helper（csc 为 Windows 自带 .NET Framework 编译器；一次编译、之后复用）
  $csc = Join-Path $env:WINDIR 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  if (-not (Test-Path $csc)) { Write-Result $false 'csc.exe not found' $steps; exit 1 }
  & $csc /nologo /target:exe /platform:anycpu /out:$HelperOut /r:System.Security.dll $HelperSource
  if ($LASTEXITCODE -ne 0) { Write-Result $false "csc compile failed ($LASTEXITCODE)" $steps; exit 1 }
  [void]$steps.Add('compile-helper')

  Write-Result $true $null $steps
  exit 0
} catch {
  Write-Result $false $_.Exception.Message $steps
  exit 1
}
`

module.exports = { SETUP_SCRIPT }
