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

# Windows 专用覆盖层：共用 cordis.patch.toml 的默认模型是 Linux 本地的 auto-router(127.0.0.1:5099)，
# 本机没有那个进程，用 profileswebcordis.patch.windows.toml 把 provider 换成本机可用的 ark。
$patchFile = Join-Path $DshHome 'profiles\web\cordis.patch.windows.toml'
$patchArgs = if (Test-Path $patchFile) { @('--patch', $patchFile) } else { @() }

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
  & dsh web --no-open @patchArgs 2>&1 | Out-File -FilePath (Join-Path $DshHome 'dsh-web.log') -Append -Encoding utf8
} else {
  & dsh web --no-open @patchArgs
}
