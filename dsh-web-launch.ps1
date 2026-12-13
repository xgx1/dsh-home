param([switch]$Service)                     # -Service: 输出重定向到日志（计划任务没有控制台）
$ErrorActionPreference = 'Continue'
$DshHome = Join-Path $env:USERPROFILE '.dsh'
$env:DSH_HOME = $DshHome
$env:PATH = "$env:USERPROFILE\.local\bin;$env:PATH"

# 固定入口 token：存在 ~\.dsh\.web-token 就用它，URL 不必每次从日志里抄。
# 文件是本机专属、gitignore 覆盖；删掉即回到「每次启动随机 token」。
$tokenFile = Join-Path $DshHome '.web-token'
if (Test-Path $tokenFile) {
  $env:DSH_WEB_TOKEN = (Get-Content $tokenFile -Raw).Trim()
}

# 默认模型/provider 不再用 Windows 专用覆盖层：2026-12-13 11:56 的 `cordis.patch.windows.toml`
# （把默认模型从 auto-router 换成云端 ark）已删除——本机现在自己跑 auto-router
# （`bin/auto-router-launch.ps1` + 计划任务 `dsh-auto-router`，池里是 ark 的 key），
# 两台机器共用 `profiles/web/cordis.patch.toml` 里的同一条路线，不再发散。
# 留个教训：`--patch` 是 **dsh 启动器** 的选项，必须放在 app 参数（`--no-open`）**之前**；
# `dsh web --no-open --patch X` 会被 web 子命令当成未知选项（2026-12-13 11:56 把实例起挂过一次）。

# 2026-12-01：Web 连挂 2 小时（看门狗每 5 分钟起一轮、每轮 1 秒就死），根因是
# profiles\web\package.json 被写进了 UTF-8 BOM，app-boot 的 readProfileManifest 直接
# JSON.parse 失败（"Unexpected token '\uFEFF'"）。BOM+CRLF 是 PowerShell 5.1
# `Out-File -Encoding utf8` / `Set-Content` 的特征，多半是某次插件/迁移脚本改写所致。
# 2026-12-02：全 C 盘扫过（~\dshprobe\scan-bom.ps1，1.95M 文件 / 243k 目录 / 19s），
# 除本文件外 .dsh 下无其它 BOM；因此这里把范围从 profiles\*.json 扩大到 $DshHome 下
# 所有 json/jsonc/yml/yaml/toml（排除 node_modules / sessions / logs / backups / cache / tmp），
# 让看门狗的自愈真正能自愈 —— 单点修文件不够，再被写一次就又停摆。
# 只改真带 BOM 的文件，正常文件不碰。需要人工全盘检查时用 bin\fix-bom.ps1。
$bomExts = @('.json', '.jsonc', '.yml', '.yaml', '.toml')
Get-ChildItem -LiteralPath $DshHome -Recurse -Depth 4 -File -ErrorAction SilentlyContinue |
  Where-Object {
    $bomExts -contains $_.Extension.ToLower() -and
    $_.FullName -notmatch '[\\/](node_modules|sessions|logs|backups|cache|tmp)[\\/]'
  } |
  ForEach-Object {
    # 日志写入本身只尽力而为：上一轮实例可能还占着 dsh-web.log，不能因为写日志失败而拦住启动。
    $note = $null
    try {
      $bytes = [IO.File]::ReadAllBytes($_.FullName)
      if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
        [IO.File]::WriteAllBytes($_.FullName, $bytes[3..($bytes.Length - 1)])
        $note = 'stripped BOM from ' + $_.FullName
      }
    } catch {
      $note = 'BOM guard failed on {0}: {1}' -f $_.FullName, $_.Exception.Message
    }
    if ($note) {
      try {
        '=== {0} {1} ===' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $note |
          Out-File -FilePath (Join-Path $DshHome 'dsh-web.log') -Append -Encoding utf8 -ErrorAction Stop
      } catch {
        # 上一轮实例还占着日志文件时忽略：写不进日志不能拦住本轮启动。
      }
    }
  }

# ── 池子服务（auto-router :5099）先于宿主拉起 ───────────────────────────────
# 2026-12-13 用户指出：`dsh` 启动时没把池子服务（auto-router）一起启动 —— 单起宿主
# 时「API 池」页面连不上 127.0.0.1:5099，默认 provider auto-router 也发不出话。
# 此前只有三处兜着：计划任务 dsh-auto-router、bin/dsh-win-watchdog.ps1、
# bin/build-and-restart-web.ps1 的预检；手动 / 看门狗直接起宿主时没人管。
# `llm-pi-ai` 的默认 provider 就是它，所以放进启动器本身：谁起 dsh，谁先保证池子在。
# 启动器幂等（5099 在听就退），与计划任务 / 看门狗重入不冲突；起不来只告警，不拦宿主。
function Test-PortListening([int]$p) {
  try {
    # 本机 Get-NetTCPConnection 的监听行 State 是空的，只能按 RemotePort -eq 0 认
    $c = Get-NetTCPConnection -LocalPort $p -ErrorAction Stop |
      Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } |
      Select-Object -First 1
    return ($null -ne $c)
  } catch { return $false }
}

function Write-LaunchLog([string]$m) {
  $line = "=== {0} {1} ===" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  try {
    $line | Out-File -FilePath (Join-Path $DshHome 'dsh-web.log') -Append -Encoding utf8 -ErrorAction Stop
  } catch {
    # 上一轮实例还占着日志文件时忽略：写不进日志不能拦住本轮启动。
  }
}

$routerPort = 5099
$routerLauncher = Join-Path $DshHome 'bin\auto-router-launch.ps1'
if (Test-PortListening $routerPort) {
  Write-LaunchLog "pool: auto-router 已在 $routerPort 监听，跳过"
} elseif (-not (Test-Path $routerLauncher)) {
  Write-LaunchLog "WARN pool: 缺少 $routerLauncher，API 池将不可用"
} else {
  Write-LaunchLog "pool: auto-router 未监听，先拉起 $routerLauncher -Service"
  try {
    $pwshExe = (Get-Command pwsh.exe -ErrorAction SilentlyContinue).Source
    if (-not $pwshExe) { $pwshExe = (Get-Command powershell.exe -ErrorAction Stop).Source }
    # conhost --headless 绕过默认终端委派，避免拉起 WezTerm 弹窗
    Start-Process -FilePath "$env:SystemRoot\System32\conhost.exe" `
      -ArgumentList @('--headless', "`"$pwshExe`"", '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$routerLauncher`"", '-Service') | Out-Null
  } catch {
    Write-LaunchLog ("WARN pool: 拉起失败（{0}）—— 宿主照常启动，池子稍后由看门狗补" -f $_.Exception.Message)
  }
  # 等池子就绪再起宿主：provider 的 baseURL 就是 5099，早起来只会发失败请求。
  $poolUp = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 2
    if (Test-PortListening $routerPort) { $poolUp = $true; break }
  }
  if ($poolUp) { Write-LaunchLog "pool: auto-router $routerPort 已就绪" }
  else { Write-LaunchLog "WARN pool: 60s 内 $routerPort 仍无监听（看 ~/.dsh/logs/auto-router.log）；宿主继续启动" }
}

# Web 宿主的工作区根（DSH 以它为默认项目目录）
Set-Location (Join-Path $env:USERPROFILE 'Project\MyAI')

# 凭据不在这里注入：DSH 自己从 $DSH_HOME\.credentials.yaml 按 apiKeyEnv 解析。

# 前台跑 Web UI；存活由计划任务 dsh-web 保证（登录触发首启 + 独立 TimeTrigger 每 5 分钟
# 看门狗，任务定义见 deploy/windows/dsh-web-task.xml —— 2026-11-24 之前看门狗挂在
# LogonTrigger 上，Task Scheduler 根本不注册，停了就再也不起来）。
# 手动重启走 bin/restart-dsh-web.ps1（WMI worker 脱离任务进程树，不会自己杀自己）。
# 日志用 Out-File -Encoding utf8：`*>>` 默认写 UTF-16LE，grep/tail 会看到乱码。
# 每轮起一个分隔行：没有时间戳的话，几十轮重启在一个只追加的文件里分不开。
if ($Service) {
  "=== {0} start dsh web ===" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') |
    Out-File -FilePath (Join-Path $DshHome 'dsh-web.log') -Append -Encoding utf8
  & dsh web --no-open 2>&1 | Out-File -FilePath (Join-Path $DshHome 'dsh-web.log') -Append -Encoding utf8
} else {
  & dsh web --no-open
}
