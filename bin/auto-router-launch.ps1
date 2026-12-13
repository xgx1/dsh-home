#Requires -Version 5
<#
  auto-router-launch.ps1 —— Windows 侧把 ~/.dsh/bin/auto-router.mjs 拉起来（127.0.0.1:5099）。

  为什么需要它：DSH 的 `llm-pi-ai` 里默认 provider 是 `auto-router`（baseURL
  http://127.0.0.1:5099/v1），Linux 侧由 systemd 单元 dsh-auto-router.service 持有；
  Windows 侧没有那个单元，于是「API 池」页面报 `连不上 auto-router（127.0.0.1:5099）`，
  默认模型也发不出一句话。见 HANDOVER-2026-12-13-web-build-release-drift.md。

  配置：AUTO_ROUTER_CONFIG = ~/.dsh/bin/auto-router.windows.json（本机可用上游 + 本机凭据路径）。
  凭据只从 ~/.dsh/.credentials.yaml 的 refs: 节按 keyRef 读，不落日志。

  用法：
    手动前台：powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\bin\auto-router-launch.ps1
    计划任务：同一个脚本加 -Service（日志追加到 ~/.dsh/logs/auto-router.log，5 分钟看门狗重入是幂等的）
#>
param([switch]$Service)

$ErrorActionPreference = 'Continue'
$DshHome = Join-Path $env:USERPROFILE '.dsh'
$mjs = Join-Path $DshHome 'bin\auto-router.mjs'
$cfgWin = Join-Path $DshHome 'bin\auto-router.windows.json'
$cfgLinux = Join-Path $DshHome 'bin\auto-router.json'
$logDir = Join-Path $DshHome 'logs'
$log = Join-Path $logDir 'auto-router.log'
$null = New-Item -ItemType Directory -Force -Path $logDir
$Port = 5099

function W($m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  if ($Service) { $line | Out-File -FilePath $log -Append -Encoding utf8 } else { Write-Host $line }
}

function Test-Listen([int]$p) {
  try {
    # 本机 Get-NetTCPConnection 的监听行 State 是空的，只能按 RemotePort -eq 0 认
    $c = Get-NetTCPConnection -LocalPort $p -ErrorAction Stop |
      Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } |
      Select-Object -First 1
    return ($null -ne $c)
  } catch { return $false }
}

if (-not (Test-Path $mjs)) { W ("FAIL missing {0}" -f $mjs); exit 1 }
if (Test-Path $cfgWin) { $env:AUTO_ROUTER_CONFIG = $cfgWin }
elseif (Test-Path $cfgLinux) { $env:AUTO_ROUTER_CONFIG = $cfgLinux; W 'WARN 没有 windows 配置，退回 Linux 配置（凭据路径可能不存在）' }
else { W 'FAIL 找不到 auto-router 配置'; exit 1 }

# 幂等：看门狗每 5 分钟重入一次，5099 已在监听就直接退（不再起第二个实例）
if (Test-Listen $Port) { W ("skip: 127.0.0.1:{0} already listening" -f $Port); exit 0 }

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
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
  "=== {0} start auto-router ===" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') |
    Out-File -FilePath $log -Append -Encoding utf8
  & $node $mjs 2>&1 | Out-File -FilePath $log -Append -Encoding utf8
} else {
  & $node $mjs
}
