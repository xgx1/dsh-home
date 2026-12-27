#Requires -Version 5
# 2026-12-27：auto-router 改由 dsh-key-pool 插件宿主（dsh-web 进程）监管 Rust core，
# Windows 不再需要独立的 dsh-auto-router 计划任务与 auto-router-launch.ps1。
# 本脚本用于清理旧计划任务，并检查插件管理的 10003 是否在听。
#
# 前置：在插件目录（dsh-extensions\plugins\dsh-key-pool）跑过 `nub run rust:build` 生成
# rust\target\release\dsh-key-pool-core.exe，并重启 dsh-web 计划任务。
#
# 用法：pwsh -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\deploy\windows\install-dsh-auto-router-task.ps1

$ErrorActionPreference = 'Continue'
$home_ = Join-Path $env:USERPROFILE '.dsh'

# 卸掉旧任务（存在才卸）
if (Get-ScheduledTask -TaskName 'dsh-auto-router' -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName 'dsh-auto-router' -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName 'dsh-auto-router' -Confirm:$false
  Write-Host 'legacy scheduled task dsh-auto-router removed'
}

# 插件宿主启动后 10003 才在听；刚重启 dsh-web 时给 60 秒
$ok = $false
for ($i = 0; $i -lt 30; $i++) {
  $c = Get-NetTCPConnection -LocalPort 10003 -ErrorAction SilentlyContinue |
    Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } | Select-Object -First 1
  if ($c) { $ok = $true; break }
  Start-Sleep -Seconds 2
}
if (-not $ok) {
  Write-Host 'FAIL: 10003 not listening - 检查 dsh-web 是否在跑（:3080），以及插件日志里 key-pool-core 的行' -ForegroundColor Red
  exit 1
}
try {
  $h = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:10003/healthz' -TimeoutSec 10
  Write-Host ('OK 10003 (dsh-key-pool Rust core) /healthz {0} {1}' -f $h.StatusCode, ($h.Content.Substring(0, [Math]::Min(120, $h.Content.Length))))
} catch {
  Write-Host ('WARN /healthz: {0}' -f $_.Exception.Message) -ForegroundColor Yellow
}
