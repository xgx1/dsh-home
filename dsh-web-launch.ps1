param([switch]$Service)                     # -Service: 去壳脱手拉起，输出直写日志（计划任务没有控制台）
$ErrorActionPreference = 'Continue'
$DshHome = Join-Path $env:USERPROFILE '.dsh'
$WebLog = Join-Path $DshHome 'dsh-web.log'
$Launcher = Join-Path $DshHome 'bin\start-detached.ps1'
$WebPort = 3080

function Test-PortListening([int]$p) {
  try {
    # 本机 Get-NetTCPConnection 的监听行 State 是空的，只能按 RemotePort -eq 0 认
    $c = Get-NetTCPConnection -LocalPort $p -ErrorAction Stop |
      Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } |
      Select-Object -First 1
    return ($null -ne $c)
  } catch { return $false }
}

# 幂等守卫：5 分钟看门狗重入时 3080 已在监听就立刻退出（不再扫描 BOM 或反复拉起）
if ($Service -and (Test-PortListening $WebPort)) { exit 0 }

function Write-SharedLog([string]$line) {
  try {
    $fs = [IO.FileStream]::new($WebLog, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try {
      $bytes = [Text.UTF8Encoding]::new($false).GetBytes($line + "`r`n")
      $fs.Write($bytes, 0, $bytes.Length)
    } finally { $fs.Dispose() }
  } catch {}
}

function Write-LaunchLog([string]$m) {
  Write-SharedLog ('=== {0} {1} ===' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m)
}

$env:DSH_HOME = $DshHome
$env:PATH = "$env:USERPROFILE\.local\bin;$env:PATH"

# 固定入口 token：存在 ~\.dsh\.web-token 就用它，URL 不必每次从日志里抄。
$tokenFile = Join-Path $DshHome '.web-token'
if (Test-Path $tokenFile) {
  $env:DSH_WEB_TOKEN = (Get-Content $tokenFile -Raw).Trim()
}

# UTF-8 BOM 自愈守卫：剥掉 $DshHome 下配置类文件的 BOM，防止 app-boot JSON.parse 失败
$bomExts = @('.json', '.jsonc', '.yml', '.yaml', '.toml')
Get-ChildItem -LiteralPath $DshHome -Recurse -Depth 4 -File -ErrorAction SilentlyContinue |
  Where-Object {
    $bomExts -contains $_.Extension.ToLower() -and
    $_.FullName -notmatch '[\\/](node_modules|sessions|logs|backups|cache|tmp)[\\/]'
  } |
  ForEach-Object {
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
    if ($note) { Write-LaunchLog $note }
  }

# ── 池子服务（auto-router :10003）先于宿主拉起 ───────────────────────────────
$routerPort = 10003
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
    Start-Process -FilePath "$env:SystemRoot\System32\conhost.exe" `
      -ArgumentList @('--headless', "`"$pwshExe`"", '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$routerLauncher`"", '-Service') | Out-Null
  } catch {
    Write-LaunchLog ("WARN pool: 拉起失败（{0}）—— 宿主照常启动，池子稍后由看门狗补" -f $_.Exception.Message)
  }
  $poolUp = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 2
    if (Test-PortListening $routerPort) { $poolUp = $true; break }
  }
  if ($poolUp) { Write-LaunchLog "pool: auto-router $routerPort 已就绪" }
  else { Write-LaunchLog "WARN pool: 60s 内 $routerPort 仍无监听（看 ~/.dsh/logs/auto-router.log）；宿主继续启动" }
}

# Web 宿主的工作区根（DSH 以它为默认项目目录）
$WorkDir = Join-Path $env:USERPROFILE 'Project\MyAI'
Set-Location $WorkDir

# 直连 node.exe + apps/cli/lib/bin.js，绕过 dsh.cmd 省掉一层 cmd.exe
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  $candidates = @(
    (Join-Path $env:USERPROFILE 'scoop\apps\nodejs-lts\current\node.exe'),
    'C:\Program Files\nodejs\node.exe'
  ) | Where-Object { Test-Path $_ }
  $node = $candidates | Select-Object -First 1
}
# 运行时试验开关：~/.dsh/tmp/node-runtime.txt 存在且指向 node.exe 时优先（删除文件即回退 PATH 的 node）
$nodeOverride = Join-Path $DshHome 'tmp\node-runtime.txt'
if (Test-Path $nodeOverride) {
  $override = (Get-Content $nodeOverride -Raw -ErrorAction SilentlyContinue)
  if ($override) { $override = $override.Trim(); if (Test-Path $override) { $node = $override } }
}
$dshBin = Join-Path $env:USERPROFILE 'Project\MyAI\deepseek-harness\apps\cli\lib\bin.js'
# Windows 覆盖层（与 Linux 不同的条目；当前：关掉 Linux 专用的 dsh-view-panel）
$overlay = Join-Path $DshHome 'profiles\web\cordis.patch.windows.toml'
# --patch 是启动器(顶层)选项，必须排在 app 参数 --no-open 之前（放后面会被 web app 解析成 unknown option）
$patchArg = if (Test-Path $overlay) { " --patch `"$overlay`"" } else { '' }

if ($Service) {
  if (-not $node -or -not (Test-Path $dshBin)) {
    Write-LaunchLog ("FAIL missing node ({0}) or dsh bin ({1})" -f $node, $dshBin)
    exit 1
  }
  $ErrorActionPreference = 'Stop'
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  $header = "=== $ts start dsh web ==="
  # 默认 CREATE_NO_WINDOW（不传 -NoConsole）：保留隐藏控制台防止 MCP/子工具弹 WezTerm，同时干掉 pwsh.exe 与 cmd.exe
  $null = & $Launcher -FilePath $node -Arguments ("`"$dshBin`" web" + $patchArg + " --no-open") -LogPath $WebLog -WorkingDirectory $WorkDir -Header $header
  exit 0
} else {
  if ($node -and (Test-Path $dshBin)) {
    if ($overlay -and (Test-Path $overlay)) { & $node $dshBin web --patch $overlay --no-open } else { & $node $dshBin web --no-open }
  } else {
    & dsh web --no-open
  }
}
