#Requires -Version 5
<#
  restart-dsh-web.ps1 —— 重启 Windows 侧 DSH Web（计划任务 dsh-web，:3080）。

  为什么不能直接 Stop-ScheduledTask + Start-ScheduledTask：
  2026-11-24 实测，在 DSH 自己的会话里跑这种「先停后起」脚本，Stop-ScheduledTask 会把任务的
  整个进程树（含调用它的 shell 与脚本本身）一起杀掉 —— 脚本死在 Stop 之后，Start 那行永远执行
  不到，DSH 就一直停着（当天就是这么掉的）。所以这里把真正的动作交给 WMI 起的 worker 进程：
  它的父进程是 WmiPrvSE，不在任务进程树里，任务被停时不会跟着死。调用方立刻返回，5 秒后 worker 动手。

  用法（在任何地方都安全，包括 DSH 自己的会话里）：
    pwsh -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\bin\restart-dsh-web.ps1
  结果看日志：%USERPROFILE%\.dsh\tmp\restart-dsh-web.log
#>
param(
  [switch]$Worker,
  [int]$DelaySeconds = 5,
  # 维护窗口：宿主已停、3080 空出来后执行；期间停用计划任务，免得 5 分钟看门狗把宿主提前拉起来。
  [string]$Before = ''
)

$ErrorActionPreference = 'Continue'
$dshHome = Join-Path $env:USERPROFILE '.dsh'
$logDir = Join-Path $dshHome 'tmp'
$log = Join-Path $logDir 'restart-dsh-web.log'
$self = Join-Path $dshHome 'bin\restart-dsh-web.ps1'
$null = New-Item -ItemType Directory -Force -Path $logDir
function W($m) { "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m | Add-Content -Path $log }

if (-not $Worker) {
  $workerCmd = 'pwsh.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Worker -DelaySeconds {1}' -f $self, $DelaySeconds
  # 前置命令要一起交给 worker：它跑在另一个进程里，参数不会自己跟过去（2026-12-13 第一次就是这么空跑的）。
  if (-not [string]::IsNullOrWhiteSpace($Before)) { $workerCmd += ' -Before "{0}"' -f ($Before -replace '"', '\"') }  W ("delegate restart of dsh-web to detached worker in {0}s" -f $DelaySeconds)
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $workerCmd }
  if ($r.ReturnValue -ne 0) { W ("FAIL spawn worker rc={0}" -f $r.ReturnValue); exit 1 }
  Write-Host ("delegated: worker pid {0}; log {1}" -f $r.ProcessId, $log)
  exit 0
}

# ---- worker：脱离任务进程树后自己干 ----
Start-Sleep -Seconds $DelaySeconds

# 有前置维护命令时先停用计划任务：任务一旦回到 Ready，5 分钟一次的时间触发器会把宿主拉起来，
# 正好插进迁移中间。worker 半路死掉时的恢复：Enable-ScheduledTask -TaskName dsh-web
$runBefore = -not [string]::IsNullOrWhiteSpace($Before)
if ($runBefore) {
  W 'worker: disable dsh-web task for the maintenance command'
  Disable-ScheduledTask -TaskName 'dsh-web' -ErrorAction SilentlyContinue | Out-Null
}

# 2026-12-02：**不能只看“3080 在监听”**。
# 真实事故：`Stop-ScheduledTask` 后旧 node 进程没死（Task Scheduler 的 Running
# 状态也没退），`Start-ScheduledTask` 变成 no-op，而下面的健康检查被**旧进程**的
# listen socket 满足，于是 W 日志报 OK、人以为重启了。结果 12:00 之后的
# dsh-web 还是 11:43 那个老进程：它在并发把 profile patch 从 .toml 换成 .yml 时
# 被热重载成了「0 条 llm-pi-ai 路由」，新会话全掉到 deepseek-official（余额 -0.11）
# → 一发消息就 402 Insufficient Balance，用户看到的就是“DSH 不能用”。
# 所以这里改成：记住旧监听进程 PID → 停任务 → 等旧 PID 真的消失（超时则强杀）
# → 启任务 → 等到一个**新 PID** 在 3080 监听。
function Get-ListenPid([int]$port) {
  try {
    # 本机实测：监听行在 Get-NetTCPConnection 里 **State 是空的**（只有对端有值的行
    # 才会填 Established/TimeWait…），所以不能按 State -eq 'Listen' 判断，
    # 要按“无对端”判断：RemotePort = 0 / RemoteAddress = 0.0.0.0。
    $c = Get-NetTCPConnection -LocalPort $port -ErrorAction Stop |
      Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } |
      Select-Object -First 1
    if ($null -eq $c) { return 0 }
    return [int]$c.OwningProcess
  } catch { return 0 }
}

$oldPid = Get-ListenPid 3080
W ("worker: old listener pid={0}" -f $(if ($oldPid -eq 0) { 'none' } else { $oldPid }))

$taskWasRunning = ((Get-ScheduledTask -TaskName 'dsh-web' -ErrorAction SilentlyContinue).State -eq 'Running')
W ('worker: stop dsh-web (taskWasRunning={0})' -f $taskWasRunning)
if ($taskWasRunning) { Stop-ScheduledTask -TaskName 'dsh-web' -ErrorAction SilentlyContinue }
$waitSec = if ($taskWasRunning) { 6 } else { 0 }
for ($i = 0; $i -lt $waitSec; $i++) {
  Start-Sleep -Seconds 1
  if ($oldPid -eq 0) { break }
  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }
}
if ($oldPid -ne 0 -and (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {
  W ("worker: killing old dsh-web tree pid={0} via taskkill /F /T" -f $oldPid)
  & taskkill.exe /F /T /PID $oldPid 2>&1 | Out-Null
  if (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) {
    Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Seconds 2
}

if ($runBefore) {
  W ("worker: maintenance command: {0}" -f $Before)
  # shortcut: 前置命令没有超时上限，卡死就人工 Enable-ScheduledTask dsh-web 再 Start-ScheduledTask
  try { & pwsh.exe -NoProfile -ExecutionPolicy Bypass -Command $Before 2>&1 | ForEach-Object { W ('  ' + $_) } }
  catch { W ("worker: maintenance command threw: {0}" -f $_) }
  W ("worker: maintenance command finished (exit {0})" -f $LASTEXITCODE)
  W 'worker: enable dsh-web task'
  Enable-ScheduledTask -TaskName 'dsh-web' -ErrorAction SilentlyContinue | Out-Null
}

W 'worker: start dsh-web'
Start-ScheduledTask -TaskName 'dsh-web'

$ok = $false
$newPid = 0
for ($i = 0; $i -lt 24; $i++) {
  Start-Sleep -Seconds 5
  $newPid = Get-ListenPid 3080
  # 关键判据：监听者必须是**新 PID**，旧 PID 复活着不算成功。
  if ($newPid -ne 0 -and $newPid -ne $oldPid) { $ok = $true; break }
}
$state = (Get-ScheduledTask -TaskName 'dsh-web').State
if ($ok) {
  W ("worker: OK 3080 listening by pid {0} (was {1}), task state={2}" -f $newPid, $oldPid, $state)
  exit 0
}
W ("worker: FAIL no new listener on 3080 after 120s (pid={0}, old={1}, task state={2}); tail dsh-web.log:" -f $newPid, $oldPid, $state)
Get-Content (Join-Path $dshHome 'dsh-web.log') -Tail 20 | ForEach-Object { W ("  " + $_) }
exit 1
