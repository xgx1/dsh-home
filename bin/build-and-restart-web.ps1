<#
  build-and-restart-web.ps1 —— 重建 harness 后**必须**重启 web 宿主；重启前先做 profile 预检，重启后核对「宿主代次 == 磁盘产物」。

  为什么需要这个脚本（2026-12-13 事故，详见
  ~/.dsh/HANDOVER-2026-12-13-web-build-release-drift.md）：
  长驻的 `dsh web` 进程把 Host 代码和客户端插件图（__DSH_BOOT__）都缓存在内存里，
  它**不会**跟着 `nub run build` 换代码。于是构建完成后：老进程继续发老图，而磁盘上的
  客户端插件 bundle 已是新代次 → 页面报
    web boot: N required entries did not activate
    ... require("react/jsx-runtime") missed the module table ...
  （0.2.3-alpha.4 把 React 从 shell seed 移到 `@deepseek-ai/dsh-client-ui-react` 这一行，
   老进程的图里没有该行，于是所有 require("react") 全 miss，6 个 required 条目连带失败。）
  这是「代次错配」，不是插件坏了，只能重启宿主。

  重启前为什么要有预检：`~/.dsh` 的 main 是两台机器共用的一条线，Linux 侧改完的
  `profiles/web/cordis.patch.toml` 拉到 Windows 后可能引用本机没有的东西
  （2026-12-13 实况：bundle `dsh-auto-continue` 解析不到、4 条 `patch: entry not found`、
  唯一的 llm provider `auto-router` 指向 `http://127.0.0.1:5099` 而 5099 上没人监听）。
  盲目重启 = 把能用的旧进程换成不能用配置，页面能开、一发消息就连接失败。

  用法：
    # 构建 + 预检 + 重启 + 四项校验（默认）
    powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\bin\build-and-restart-web.ps1
    # 只构建、不重启（看构建是否成功）
    ... -NoRestart
    # 只校验当前在跑的宿主（不构建、不重启、不预检）
    ... -VerifyOnly
    # 预检不过但确认要上（例如先起好 auto-router 再重启）
    ... -Force

  判据（任一不过即 exit 1）：
    预检：无解析不到的 bundle；本地 baseURL 端口有监听；provider 的 apiKeyEnv 有键
    重启：3080 的监听 PID **真的换了**（旧 PID 复活不算）
    校验：__DSH_BOOT__.release.version == 磁盘 <repo>/package.json version
          启动图里有 React 提供行 @deepseek-ai/dsh-client-ui-react
          启动图广告的每条 URL（batch combo + 每行 one-resource URL）都 200
          dsh-web.log 本轮回合没有 "required entries did not activate"
#>
param(
  [switch]$VerifyOnly,
  [switch]$SkipBuild,
  [switch]$NoRestart,
  [switch]$Force,
  [string]$Repo = (Join-Path $env:USERPROFILE 'Project\MyAI\deepseek-harness'),
  [string]$Profile = 'web',
  [int]$Port = 3080
)

$ErrorActionPreference = 'Continue'
$dshHome = Join-Path $env:USERPROFILE '.dsh'
$logDir = Join-Path $dshHome 'tmp'
$null = New-Item -ItemType Directory -Force -Path $logDir
$log = Join-Path $logDir 'build-and-restart-web.log'
$fail = 0
$warn = 0
function W($m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m
  Write-Host $line
  Add-Content -Path $log -Value $line
}

function Get-ListenPid([int]$p) {
  try {
    $c = Get-NetTCPConnection -LocalPort $p -ErrorAction Stop |
      Where-Object { $_.RemotePort -eq 0 -or $_.State -eq 'Listen' } |
      Select-Object -First 1
    if ($null -eq $c) { return 0 }
    return [int]$c.OwningProcess
  } catch { return 0 }
}

function Test-PortListening([int]$p) { return ((Get-ListenPid $p) -ne 0) }

function Get-WebToken {
  $f = Join-Path $dshHome '.web-token'
  if (Test-Path $f) { return (Get-Content $f -Raw).Trim() }
  $m = Select-String -Path (Join-Path $dshHome 'dsh-web.log') -Pattern 'dsh web: http://[^\s]*token=([\w\-]+)' -AllMatches |
    Select-Object -Last 1
  if ($m) { return $m.Matches[0].Groups[1].Value }
  return $null
}

# 从注入 HTML 里抠出 __DSH_BOOT__ 的 JSON（按括号配对，跳过字符串内的花括号）
function Get-BootGraph([string]$html) {
  $i = $html.IndexOf('__DSH_BOOT__')
  if ($i -lt 0) { return $null }
  $s = $html.IndexOf('{', $i)
  if ($s -lt 0) { return $null }
  $depth = 0; $inStr = $false; $esc = $false; $json = $null
  for ($j = $s; $j -lt $html.Length; $j++) {
    $c = $html[$j]
    if ($inStr) {
      if ($esc) { $esc = $false }
      elseif ($c -eq [char]'\') { $esc = $true }
      elseif ($c -eq [char]'"') { $inStr = $false }
    } else {
      if ($c -eq [char]'"') { $inStr = $true }
      elseif ($c -eq [char]'{') { $depth++ }
      elseif ($c -eq [char]'}') {
        $depth--
        if ($depth -eq 0) { $json = $html.Substring($s, $j - $s + 1); break }
      }
    }
  }
  if (-not $json) { return $null }
  return $json | ConvertFrom-Json
}

# ---- 1. 构建（默认做） ----
if (-not $VerifyOnly -and -not $SkipBuild) {
  if (-not (Test-Path $Repo)) { W ("FAIL repo not found: {0}" -f $Repo); exit 1 }
  W ("build: nub run build in {0}" -f $Repo)
  Push-Location $Repo
  try {
    & nub run build 2>&1 | Tee-Object -FilePath (Join-Path $logDir 'build-and-restart-web.build.log') -Append
    $code = $LASTEXITCODE
  } finally { Pop-Location }
  if ($code -ne 0) { W ("FAIL build exit={0}；宿主未动（旧产物仍在跑）" -f $code); exit 1 }
  W 'build: OK'
}

# ---- 2. 重启前预检：把「能解析、能路由」先证一遍，别把能用的旧进程换成不能用的新配置 ----
if (-not $VerifyOnly) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  $cli = Join-Path $Repo 'apps\cli\lib\bin.js'
  if (-not $node -or -not (Test-Path $cli)) {
    W 'WARN 找不到 node 或 apps\cli\lib\bin.js，跳过 profile 预检'
    $warn++
  } else {
    # Windows 覆盖层已删除（本机自跑 auto-router），预检与宿主看的是同一份 profile
    W ("preflight: dsh --profile {0} --dump-config" -f $Profile)
    $dumpText = (& $node $cli --profile $Profile --dump-config 2>&1 | Out-String)
    $dumpCode = $LASTEXITCODE

    # 2a 解析不到的 bundle（整包会被静默跳过）
    $missingBundles = [regex]::Matches($dumpText, 'cannot resolve profile bundle "([^"]+)"') |
      ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
    foreach ($b in $missingBundles) {
      W ("FAIL 预检: profile bundle 解析不到 → {0}（整包被跳过；修 package.json / 装依赖后再重启）" -f $b)
      $fail++
    }

    # 2b 补丁打空：行 id 漂移，改了等于没改
    $staleIds = [regex]::Matches($dumpText, 'patch: entry "([^"]+)" not found') |
      ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
    foreach ($s in $staleIds) {
      W ("WARN 预检: patch 目标行不存在 → {0}（该条 patch 静默无效，多半是行 id 漂移）" -f $s)
      $warn++
    }

    # 2c llm provider 的本地 baseURL 必须有监听，否则一发消息就连接失败
    #     `--dump-config` 的产物是 YAML 风味（`baseURL: http://...`），不带引号，两种写法都要认
    $baseUrls = [regex]::Matches($dumpText, '(?m)baseURL\s*[:=]\s*"?([^"\r\n]+?)"?\s*$') |
      ForEach-Object { $_.Groups[1].Value.Trim() } | Sort-Object -Unique
    $localPorts = @()
    foreach ($u in $baseUrls) {
      $m = [regex]::Match($u, '^https?://(127\.0\.0\.1|localhost|\[::1\]):(\d+)')
      if ($m.Success) { $localPorts += [int]$m.Groups[2].Value } else { W ("preflight: 远端 provider {0}（无法从本机验证，跳过）" -f $u) }
    }
    foreach ($p in ($localPorts | Sort-Object -Unique)) {
      if (Test-PortListening $p) { W ("preflight: 本地 provider 端口 {0} 有监听" -f $p) }
      elseif ($p -eq 5099 -and (Get-ScheduledTask -TaskName 'dsh-auto-router' -ErrorAction SilentlyContinue)) {
        # auto-router 是 dsh 默认 provider 的本机路由：计划任务在就直接拉起来，不用人工救
        W 'preflight: 5099 无人监听，拉起计划任务 dsh-auto-router'
        Start-ScheduledTask -TaskName 'dsh-auto-router' -ErrorAction SilentlyContinue
        $up = $false
        for ($i = 0; $i -lt 15; $i++) { Start-Sleep -Seconds 2; if (Test-PortListening 5099) { $up = $true; break } }
        if ($up) { W 'preflight: 5099 已就绪（auto-router 拉起成功）' }
        else { W 'FAIL 预检: dsh-auto-router 任务拉不起来（看 ~/.dsh/logs/auto-router.log）'; $fail++ }
      }
      else { W ("FAIL 预检: provider baseURL 指向 127.0.0.1:{0} 但没有进程监听 → 重启后所有模型请求都会失败" -f $p); $fail++ }
    }

    # 2d provider 的 apiKeyEnv 要能在 .credentials.yaml refs 或环境变量里找到
    $credPath = Join-Path $dshHome '.credentials.yaml'
    $credText = if (Test-Path $credPath) { Get-Content $credPath -Raw } else { '' }
    $envNames = [regex]::Matches($dumpText, '(?m)apiKeyEnv\s*[:=]\s*"?([^"\r\n]+?)"?\s*$') |
      ForEach-Object { $_.Groups[1].Value.Trim() } | Sort-Object -Unique
    foreach ($n in $envNames) {
      $inCred = $credText -match ("(?m)^\s*" + [regex]::Escape($n) + ":")
      $inEnv = [bool][Environment]::GetEnvironmentVariable($n)
      if (-not $inCred -and -not $inEnv) {
        W ("WARN 预检: provider 需要 {0}，但 .credentials.yaml 与进程环境里都没有" -f $n)
        $warn++
      }
    }

    if ($dumpCode -ne 0) { W ("WARN 预检: --dump-config exit={0}" -f $dumpCode); $warn++ }
    if ($fail -eq 0) { W 'preflight: OK' }
  }
}

if ($fail -gt 0 -and -not $Force) {
  W 'preflight: FAIL —— 未重启宿主（旧配置继续跑）。修好预检项后重跑，或加 -Force 强行上'
  exit 1
}
if ($fail -gt 0 -and $Force) { W 'preflight: FAIL 但 -Force，继续'; $fail = 0 }

if ($NoRestart) { W 'NoRestart：预检结束（未重启、未做运行时校验）'; exit 0 }

# ---- 3. 重启宿主 ----
if (-not $VerifyOnly) {
  $oldPid = Get-ListenPid $Port
  W ("restart dsh-web (old listener pid={0})" -f $(if ($oldPid -eq 0) { 'none' } else { $oldPid }))
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dshHome 'bin\restart-dsh-web.ps1') | ForEach-Object { W $_ }
  $newPid = $oldPid
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 4
    $p = Get-ListenPid $Port
    if ($p -ne 0 -and $p -ne $oldPid) { $newPid = $p; break }
  }
  if ($newPid -eq $oldPid) {
    W ("FAIL 没有新 PID 监听 {0}（120s）；看 {1}" -f $Port, (Join-Path $dshHome 'tmp\restart-dsh-web.log'))
    exit 1
  }
  W ("restart: OK new listener pid={0}" -f $newPid)
}

# ---- 4. 校验「宿主代次 == 磁盘产物」+ 图自洽 ----
$pkgPath = Join-Path $Repo 'package.json'
if (-not (Test-Path $pkgPath)) { W ("FAIL missing {0}" -f $pkgPath); exit 1 }
$diskVersion = (Get-Content $pkgPath -Raw | ConvertFrom-Json).version

$token = Get-WebToken
if (-not $token) { W 'FAIL 拿不到 web token（.web-token 缺失且日志里没有）；无法校验'; exit 1 }
$base = "http://127.0.0.1:$Port/"
try {
  $null = Invoke-WebRequest -UseBasicParsing -Uri ($base + '?token=' + $token) -SessionVariable sess -TimeoutSec 30 -MaximumRedirection 5
  $resp = Invoke-WebRequest -UseBasicParsing -Uri $base -WebSession $sess -TimeoutSec 30
} catch { W ("FAIL 取页面失败: {0}" -f $_.Exception.Message); exit 1 }

$graph = Get-BootGraph $resp.Content
if ($null -eq $graph) { W 'FAIL 页面里没有 __DSH_BOOT__（宿主没起来 / 不是 web profile）'; exit 1 }

$hostVersion = $graph.release.version
$hostCommit = $graph.release.commit
if ($hostVersion -ne $diskVersion) {
  W ("FAIL 代次错配：宿主 {0} / 磁盘 {1}（commit {2}）→ 必须重启 dsh-web，否则插件图与产物不一致" -f $hostVersion, $diskVersion, $hostCommit)
  $fail++
} else {
  W ("graph: release={0} commit={1} entries={2} batches={3}" -f $hostVersion, $hostCommit, $graph.entries.Count, $graph.batches.Count)
}

$ids = @($graph.entries | ForEach-Object { $_.id })
if ($ids -contains '@deepseek-ai/dsh-client-ui-react') {
  W 'graph: React provider row @deepseek-ai/dsh-client-ui-react present'
} else {
  W 'FAIL 启动图缺 @deepseek-ai/dsh-client-ui-react 行 → 所有 require("react"/"react/jsx-runtime") 会 miss module table'
  $fail++
}

$urls = @()
$urls += @($graph.batches | ForEach-Object { $_.url })
$urls += @($graph.entries | ForEach-Object { $_.url })
$bad = @()
foreach ($u in $urls) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ($base + $u) -WebSession $sess -TimeoutSec 60
    if ($r.StatusCode -ne 200) { $bad += ("{0} {1}" -f $r.StatusCode, $u) }
  } catch { $bad += ("ERR {0}" -f $u) }
}
if ($bad.Count -gt 0) {
  W ("FAIL {0}/{1} 个广告 URL 不可用：" -f $bad.Count, $urls.Count)
  $bad | ForEach-Object { W ("  " + $_) }
  $fail++
} else {
  W ("graph: 全部 {0} 个广告 URL 均 200（{1} batch combo + {2} row）" -f $urls.Count, $graph.batches.Count, $graph.entries.Count)
}

# ---- 5. 宿主日志最后一轮有没有 required 失败 ----
$webLog = Join-Path $dshHome 'dsh-web.log'
if (Test-Path $webLog) {
  $tail = Get-Content $webLog -Tail 400
  $mark = -1
  for ($i = $tail.Count - 1; $i -ge 0; $i--) { if ($tail[$i] -like '*start dsh web*') { $mark = $i; break } }
  $round = if ($mark -ge 0) { $tail[$mark..($tail.Count - 1)] } else { $tail }
  $boot = @($round | Select-String -Pattern 'required entries did not activate|web boot:')
  if ($boot.Count -gt 0) {
    W 'FAIL dsh-web.log 本轮出现 boot 失败：'
    $boot | ForEach-Object { W ('  ' + $_.Line) }
    $fail++
  } else {
    W 'dsh-web.log: 本轮回合无 boot 失败'
  }
}

if ($fail -gt 0) { W ("RESULT: FAIL ({0} 项, {1} 警告)" -f $fail, $warn); exit 1 }
if ($warn -gt 0) { W ("RESULT: OK（{0} 项警告，见上）— 宿主代次与产物一致，启动图完整" -f $warn); exit 0 }
W 'RESULT: OK — 宿主代次与产物一致，启动图完整'
exit 0
