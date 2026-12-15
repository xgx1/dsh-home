#Requires -Version 5
<#
  auto-router-launch.ps1 —— Windows 侧把 ~/.dsh/bin/auto-router.mjs 拉起来（127.0.0.1:10003）。

  去壳（2026-12-13）：-Service 模式下通过 start-detached.ps1 把日志句柄直接交给 node.exe（DETACHED_PROCESS），
  拉起后 pwsh 立刻退出，不再常驻吃内存，也不留 conhost.exe；5 分钟看门狗重入幂等。

  用法：
    手动前台：pwsh -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\bin\auto-router-launch.ps1
    计划任务：同一个脚本加 -Service（日志追加到 ~/.dsh/logs/auto-router.log）
#>
param([switch]$Service)

$ErrorActionPreference = 'Continue'
$DshHome = Join-Path $env:USERPROFILE '.dsh'
$mjs = Join-Path $DshHome 'bin\auto-router.mjs'
$cfgWin = Join-Path $DshHome 'bin\auto-router.windows.json'
$cfgLinux = Join-Path $DshHome 'bin\auto-router.json'
$logDir = Join-Path $DshHome 'logs'
$log = Join-Path $logDir 'auto-router.log'
$launcher = Join-Path $DshHome 'bin\start-detached.ps1'
$Port = 10003

function Test-Listen([int]$p) {
  try {
    # 本机 Get-NetTCPConnection 的监听行 State 是空的，只能按 RemotePort -eq 0 认
    $c = Get-NetTCPConnection -LocalPort $p -ErrorAction Stop |
      Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } |
      Select-Object -First 1
    return ($null -ne $c)
  } catch { return $false }
}

# 幂等：看门狗每 5 分钟重入一次，10003 已在监听就静默秒退（不刷日志、不锁文件）
if (Test-Listen $Port) { exit 0 }

$null = New-Item -ItemType Directory -Force -Path $logDir

function Write-SharedLine([string]$path, [string]$line) {
  try {
    $fs = [IO.FileStream]::new($path, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try {
      $bytes = [Text.UTF8Encoding]::new($false).GetBytes($line + "`r`n")
      $fs.Write($bytes, 0, $bytes.Length)
    } finally { $fs.Dispose() }
  } catch {}
}

function W($m) {
  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  if ($Service) { Write-SharedLine $log $line } else { Write-Host $line }
}

if (-not (Test-Path $mjs)) { W ("FAIL missing {0}" -f $mjs); exit 1 }
if (Test-Path $cfgWin) { $env:AUTO_ROUTER_CONFIG = $cfgWin }
elseif (Test-Path $cfgLinux) { $env:AUTO_ROUTER_CONFIG = $cfgLinux; W 'WARN 没有 windows 配置，退回 Linux 配置（凭据路径可能不存在）' }
else { W 'FAIL 找不到 auto-router 配置'; exit 1 }

# 与 dsh-web-launch.ps1 同源：tmp\node-runtime.txt 指定的运行时优先，没有覆盖才用 PATH 的 node
$node = $null
$nodeOverride = Join-Path $DshHome 'tmp\node-runtime.txt'
if (Test-Path $nodeOverride) {
  $override = (Get-Content $nodeOverride -Raw -ErrorAction SilentlyContinue)
  if ($override) { $override = $override.Trim(); if (Test-Path $override) { $node = $override } }
}
if (-not $node) { $node = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $node) {
  $candidates = @(
    (Join-Path $env:USERPROFILE 'scoop\apps\nodejs-lts\current\node.exe'),
    'C:\Program Files\nodejs\node.exe'
  ) | Where-Object { Test-Path $_ }
  $node = $candidates | Select-Object -First 1
}
if (-not $node) { W 'FAIL node not found on PATH'; exit 1 }

W ("start auto-router: {0} {1} (config {2})" -f $node, $mjs, $env:AUTO_ROUTER_CONFIG)
if ($Service) {
  $ErrorActionPreference = 'Stop'
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  $header = "=== $ts start auto-router ==="
  $null = & $launcher -FilePath $node -Arguments "`"$mjs`"" -LogPath $log -WorkingDirectory $DshHome -NoConsole -Header $header
  exit 0
} else {
  & $node $mjs
}
