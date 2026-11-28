// 命令沙箱 · 阶段 1/3：提权安装脚本（PowerShell 5.1 兼容）。
// 由 setup.js 写入 userData/sandbox/setup.ps1 后以管理员权限运行（普通桌面环境弹 UAC，
// 提权 shell 下静默提升）。幂等：组/账号/防火墙规则/交换目录/helper 均为 ensure 语义；
// 账号已存在且密码文件仍可解密时沿用密码（不重置）；停用不回滚（账号与规则保留）。
// 双账号（阶段 3，D3/D4）：offline 全禁联网；net 端口级放行（出站 TCP 80/443 + DNS 53）。
// 结果写 <DataDir>/setup-result.json：{ ok, steps[], error?, account, swapDir }。
const SETUP_SCRIPT = `
param(
  [Parameter(Mandatory = $true)][string]$DataDir,
  [Parameter(Mandatory = $true)][string]$AppUser,
  [string]$Account = 'MiniAgentSandbox',
  [string]$NetAccount = 'MiniAgentSandboxNet',
  [string]$Group = 'MiniAgentSandboxUsers',
  [string]$SwapDir = 'C:\\\\ProgramData\\\\MiniAgentSandbox',
  [Parameter(Mandatory = $true)][string]$HelperSource,
  [Parameter(Mandatory = $true)][string]$HelperOut
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$steps = New-Object System.Collections.ArrayList
function Write-Result([bool]$Ok, [string]$Error, $Steps) {
  @{ ok = $Ok; error = $Error; steps = $Steps; account = $Account; netAccount = $NetAccount; swapDir = $SwapDir } |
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

# 沙箱账号安装（keep-reset-create 三分支幂等）：密码 DPAPI CurrentUser 加密落盘。
function Install-Account([string]$Name, [string]$PwFile, [string]$Label, [string]$CreateStep, [string]$KeepStep, [string]$ResetStep) {
  $user = Get-LocalUser -Name $Name -ErrorAction SilentlyContinue
  $keep = $false
  if ($user -and (Test-Path $PwFile)) {
    try {
      $existing = [Convert]::FromBase64String((Get-Content $PwFile -Raw).Trim())
      $null = [Security.Cryptography.ProtectedData]::Unprotect($existing, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      $keep = $true
    } catch { $keep = $false }
  }
  if ($keep) {
    [void]$steps.Add($KeepStep)
    return
  }
  $password = New-RandomPassword
  if ($user) {
    Set-LocalUser -Name $Name -Password (ConvertTo-SecureString $password -AsPlainText -Force)
    [void]$steps.Add($ResetStep)
  } else {
    New-LocalUser -Name $Name -Password (ConvertTo-SecureString $password -AsPlainText -Force) -FullName $Label -Description $Label -AccountNeverExpires -PasswordNeverExpires | Out-Null
    [void]$steps.Add($CreateStep)
  }
  $bytes = [Text.Encoding]::UTF8.GetBytes($password)
  $enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [IO.File]::WriteAllText($PwFile, [Convert]::ToBase64String($enc))
}

try {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

  # 1) 账号组
  if (-not (Get-LocalGroup -Name $Group -ErrorAction SilentlyContinue)) {
    New-LocalGroup -Name $Group -Description 'Mini-Agent sandbox accounts' | Out-Null
    [void]$steps.Add('create-group')
  }

  # 2) 离线沙箱账号（断网；文件边界由 ACL 承担）
  Install-Account $Account (Join-Path $DataDir 'offline.password') 'Mini-Agent command sandbox (offline)' 'create-account' 'keep-account' 'reset-account'

  # 3) 联网沙箱账号（阶段 3，端口级放行；文件边界与离线账号同构）
  Install-Account $NetAccount (Join-Path $DataDir 'net.password') 'Mini-Agent command sandbox (network)' 'net-create' 'net-keep' 'net-reset'

  # 4) 组成员：沙箱组 + Users（仅为取得交互登录权，CreateProcessWithLogonW 所需；
  #    写边界由 ACL + 防火墙承担，见引入方案 §3.6 已知边界）
  foreach ($member in @($Account, $NetAccount)) {
    foreach ($g in @($Group, 'Users')) {
      try { Add-LocalGroupMember -Group $g -Member $member -ErrorAction Stop } catch { }
    }
  }

  # 5) 交换目录（helper 与两个沙箱账号共享的输出区）：重建显式 ACL；
  #    用 *SID 写法避免非英文系统上的组名本地化问题
  New-Item -ItemType Directory -Force -Path $SwapDir | Out-Null
  icacls $SwapDir /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "$($AppUser):(OI)(CI)F" "$($Account):(OI)(CI)M" "$($NetAccount):(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Result $false "icacls swap dir failed ($LASTEXITCODE)" $steps; exit 1 }
  [void]$steps.Add('swap-dir')

  # 6) 防火墙：离线账号出入站全禁；联网账号用「互补端口段封锁」实现白名单——
  #    Windows 防火墙里 block 优先于 allow，全禁+放行需要 IPsec 认证旁路（真机验证不可用），
  #    故改为封锁 80/443/53 之外的 TCP/UDP 端口段：未被封锁的端口即白名单。
  #    端口级而非域名级——域名级过滤需回环代理，属后续工作（引入方案 §3.3/§十）。
  $sidOff = ([System.Security.Principal.NTAccount]$Account).Translate([System.Security.Principal.SecurityIdentifier]).Value
  $sddlOff = "D:(A;;CC;;;$sidOff)"
  $sidNet = ([System.Security.Principal.NTAccount]$NetAccount).Translate([System.Security.Principal.SecurityIdentifier]).Value
  $sddlNet = "D:(A;;CC;;;$sidNet)"
  Get-NetFirewallRule -Group 'MiniAgentSandbox' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox offline block-out' -Group 'MiniAgentSandbox' -Direction Outbound -Action Block -Profile Any -Enabled True -LocalUser $sddlOff | Out-Null
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox offline block-in' -Group 'MiniAgentSandbox' -Direction Inbound -Action Block -Profile Any -Enabled True -LocalUser $sddlOff | Out-Null
  [void]$steps.Add('firewall')
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox net block-out-tcp' -Group 'MiniAgentSandbox' -Direction Outbound -Action Block -Profile Any -Enabled True -Protocol TCP -RemotePort 1-52,54-79,81-442,444-65535 -LocalUser $sddlNet | Out-Null
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox net block-out-udp' -Group 'MiniAgentSandbox' -Direction Outbound -Action Block -Profile Any -Enabled True -Protocol UDP -RemotePort 1-52,54-65535 -LocalUser $sddlNet | Out-Null
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox net block-icmp4' -Group 'MiniAgentSandbox' -Direction Outbound -Action Block -Profile Any -Enabled True -Protocol ICMPv4 -LocalUser $sddlNet | Out-Null
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox net block-icmp6' -Group 'MiniAgentSandbox' -Direction Outbound -Action Block -Profile Any -Enabled True -Protocol ICMPv6 -LocalUser $sddlNet | Out-Null
  New-NetFirewallRule -DisplayName 'MiniAgent sandbox net block-in' -Group 'MiniAgentSandbox' -Direction Inbound -Action Block -Profile Any -Enabled True -LocalUser $sddlNet | Out-Null
  [void]$steps.Add('firewall-net')

  # 7) 编译 helper（csc 为 Windows 自带 .NET Framework 编译器；一次编译、之后复用）
  $csc = Join-Path $env:WINDIR 'Microsoft.NET\\\\Framework64\\\\v4.0.30319\\\\csc.exe'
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
