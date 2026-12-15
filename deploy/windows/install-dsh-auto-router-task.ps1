#Requires -Version 5
# 安装/修复 Windows 侧 dsh-auto-router 计划任务（:10003 登录自启 + 5 分钟看门狗）。
#
# 用法：pwsh -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\deploy\windows\install-dsh-auto-router-task.ps1
#
# 为什么要有这个任务：DSH 的 llm-pi-ai 默认 provider 是 auto-router（127.0.0.1:10003）。
# Linux 侧由 systemd 单元 dsh-auto-router.service 持有；Windows 侧没有，于是「API 池」
# 页面报 `连不上 auto-router（127.0.0.1:10003）`、默认模型发不出话。任务定义与 dsh-web
# 同构（登录触发首启 + 独立 TimeTrigger 看门狗，别把 Repetition 挂在 LogonTrigger 上，
# 那样 Task Scheduler 根本不注册）。看门狗重入是幂等的：启动器见 10003 在听就退。

$ErrorActionPreference = 'Stop'
$home_ = Join-Path $env:USERPROFILE '.dsh'
$xmlPath = Join-Path $home_ 'deploy\windows\dsh-auto-router-task.xml'
$launcher = Join-Path $home_ 'bin\auto-router-launch.ps1'
if (-not (Test-Path $xmlPath)) { throw "missing $xmlPath" }
if (-not (Test-Path $launcher)) { throw "missing $launcher" }

$xml = Get-Content -Raw -LiteralPath $xmlPath
# Register-ScheduledTask -Xml 只吃裸 XML；带 <?xml ... encoding?> 声明会报「无法切换编码」
$xml = ($xml -split "`n" | Where-Object { $_ -notmatch '^<\?xml' }) -join "`n"
# 本机化：当前用户 SID 与启动器绝对路径
$sid = ([Security.Principal.WindowsIdentity]::GetCurrent()).User.Value
$user = $env:USERNAME
$xml = $xml -replace '<UserId>S-1-5-21-[0-9-]+</UserId>', "<UserId>$sid</UserId>"
$xml = $xml -replace '<UserId>SXHOME\\Admin</UserId>', "<UserId>$env:COMPUTERNAME\$user</UserId>"
$xml = $xml -replace 'C:\\Users\\Admin\\.dsh\\bin\\auto-router-launch.ps1', (($launcher -replace '\\', '\\'))

Stop-ScheduledTask -TaskName 'dsh-auto-router' -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
Register-ScheduledTask -TaskName 'dsh-auto-router' -Xml $xml -Force | Out-Null

Start-ScheduledTask -TaskName 'dsh-auto-router'
$ok = $false
for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Seconds 2
  $listen = Get-NetTCPConnection -LocalPort 10003 -ErrorAction SilentlyContinue |
    Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } | Select-Object -First 1
  if ($listen) { $ok = $true; break }
}
$info = Get-ScheduledTaskInfo -TaskName 'dsh-auto-router'
if (-not $ok) {
  Write-Host 'FAIL: 10003 not listening; tail of auto-router.log:' -ForegroundColor Red
  Get-Content (Join-Path $home_ 'logs\auto-router.log') -Tail 30 -ErrorAction SilentlyContinue
  exit 1
}
Write-Host ("OK 10003 pid={0} task={1} next={2}" -f ((Get-NetTCPConnection -LocalPort 10003 | Where-Object { $_.RemotePort -eq 0 } | Select-Object -First 1).OwningProcess), (Get-ScheduledTask -TaskName 'dsh-auto-router').State, $info.NextRunTime)
try {
  $h = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:10003/healthz' -TimeoutSec 10
  Write-Host ("OK /healthz {0} {1}" -f $h.StatusCode, ($h.Content.Substring(0, [Math]::Min(160, $h.Content.Length))))
} catch { Write-Host ("WARN /healthz: {0}" -f $_.Exception.Message) -ForegroundColor Yellow }
if (-not $info.NextRunTime) {
  Write-Host 'WARN: NextRunTime 为空 —— 看门狗可能又没注册（查 schtasks /query /tn dsh-auto-router /v /fo LIST 的 Repeat 行）' -ForegroundColor Yellow
}
