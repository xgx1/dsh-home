# 交接：Windows 侧切到单线 main（2026-12-13）

> 给 **Windows 机上那个 DSH/AI** 看的作业单。Linux 机（Arch）这次已经做完自己那一侧，你那边照下面走一遍即可。

## 一句话

`windows` 分支**已退役**：`origin/windows` 已删除，两台机器都跟 `main`。你本地的 `windows` 分支是你自己的、不会被动，
所以旧提交一份没丢；远端另外留了 tag `windows-final-20261213`（指向退役前 tip `2cff108`）作兜底。

## 为什么退役（有证据，不是感觉）

- 退役前 `origin/windows` 落后 `main` **45 个提交**、自己攒了 **12 个未回流提交**（最后动工 2026-12-04）。
- 分支当初是为放平台差异，但这些平台文件**本来就在 `main` 上、两边完全一致**：`deploy/windows/install-dsh-web-task.ps1`、
  `deploy/windows/dsh-web-task.xml`、`dsh-web-launch.ps1`、`bin/restart-dsh-web.ps1`、`bin/zg-mcp.cmd`。
- `profiles/web/package.json` 的 `link:` 两边都是同样的相对路径 `../../../projects/MyAI/deepseek-harness/...`，也不是平台差异；
  而 `windows` 那份反而更旧（还挂着 `billion-context`、`dsh-auto-continue`，bundle 里还有 `dsh-sidebar-taskbar`，缺 `dsh-key-pool`、`dsh-tool-rust-ptc`）。

## 已从 `windows` 抢救回 `main` 的三处修复（你不用再搬）

| 文件 | 修的是什么 |
|---|---|
| `dsh-web-launch.ps1` | 启动时清掉 `$DshHome` 下 json/jsonc/yml/yaml/toml 的 UTF-8 BOM（2026-12-01 连挂 2 小时的根因：BOM 让 `readProfileManifest` 的 JSON.parse 崩） |
| `bin/restart-dsh-web.ps1` | 重启判据从「3080 在监听」改成「**新 PID** 在监听」；`Stop-ScheduledTask` 后旧 node 不死时强杀（否则 `Start-ScheduledTask` 是 no-op，健康检查被旧进程满足） |
| `bin/zg-mcp.cmd` | `zg 0.3.x` 起 CLI 是 flag 形式：`zg --server --stdio`（旧写法 `zg server --stdio` 会让 MCP 客户端无限重连） |

## 你要做的事（PowerShell，按序）

```powershell
cd $env:USERPROFILE/.dsh

# 1. 先收好本地未提交的东西（.credentials.yaml / sessions / logs 都是忽略项，不会被碰）
git status --short
#   有改动就先：git add -A; git commit -m "wip: 切到 main 前的本地快照"

# 2. 取远端最新，并把 main 建到最新
git fetch --prune origin
git checkout -B main origin/main

# 3. 删掉本地 windows 分支（内容仍在 tag windows-final-20261213 里）
git branch -D windows
```

```powershell
# 4. 重装 profile 依赖（main 的 profiles/web 有新增/移除的 link: 依赖）
dsh plugin --profile web install

# 5. 修/装计划任务（先停旧实例、重注册、起一轮并验收 3080）
powershell -NoProfile -ExecutionPolicy Bypass -File $env:USERPROFILE/.dsh/deploy/windows/install-dsh-web-task.ps1
```

### 验收

```powershell
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:3080/   # 期望 401（未带 token 属正常）
schtasks /query /tn dsh-web /v /fo LIST | Select-String 'Next Run Time','Repeat: Every'  # 前者有值、后者 5 分钟
git log --oneline -1                                        # 应是 main 上的最新提交
```

## 配置形态变了：YAML → TOML

`main` 上 profile 配置早已迁到 TOML：`profiles/web/cordis.patch.toml`（原来叫 `cordis.patch.yml`）。你以前在 `.yml` 里手改过的东西，
要改写成 TOML 落到 `cordis.patch.toml`；注意 home 级 patch 层启动时**只认** `cordis.patch.toml`（`dsh --dump-config` 才看 `.yml`），改错文件等于没改。

## `windows` 分支独有、但没并进 `main` 的东西（自己判断要不要）

要就取：`git fetch --tags; git checkout windows-final-20261213 -- <路径>`

| 路径 | 建议 |
|---|---|
| `agent-configs.yaml`、`bin/agent-configs.py`、`bin/audit-agent-configs.py` | 按项目放行技能的治理层，`main` 已于 2026-12-04 删除并停用，**别复活** |
| `bin/migrate-workspaces.py` | 一次性迁移脚本，`main` 已删；真需要再取 |
| `hooks/caveman-session-context.js`、`hooks/ponytail-hooks.json` | 旧 hook 方案；`main` 的 `hooks/` 是现在权威 |
| `profiles/acp`、`profiles/sdk`、`profiles/sdk-minimal`、`profiles/tui` | 只有 `windows` 有。**Windows 上真在用这些 profile 才取**，取前确认 `link:` 路径在 Windows 上成立 |
| `profiles/headless/{cordis.patch.toml,cordis.toml,nub.lock}` | `main` 的 headless 是 YAML 版且没人用，`windows` 这份是 TOML 版；先确认你是否需要 headless |
| `HANDOVER-2026-12-02-dsh-boot-fixes.md` | 历史交接文档，纯参考 |

## 不要从 `windows` 搬的东西（Linux 专属，搬过去必报错）

`bin/auto-router.{json,mjs}`、`deploy/systemd-user/{dsh-auto-router,disk-gc,mdview}.service`、`dsh-disk-gc.timer`。

## 以后的规矩（已写进 `AGENTS.md` 与 `README.md`）

- **只有一条线：`main`**。改完直接 `git commit` + `git push`，不要另建 `windows` 分支。
- 真需要「换平台就该不一样」的东西（PowerShell 启动器、计划任务定义），用文件名或注释区分后一起进 `main`，靠调用处选择。
- 拉取一律 `git checkout main && git pull`。

## Linux 侧同时做的、会影响你的变化

- 只剩一个 home、一个实例：`dsh-web-dev`(3081)、`dsh-web-desktop`(3082) 与它们各自的 home 全删；`~/.dsh` 是唯一 home。
- `profiles/web/cordis.patch.toml` 的 provider 表精简到**只剩 `auto-router`**（Linux 本地自动路由）。你若靠别的 provider 的键名启动，需要在 TOML 里自行补回。
- 检出位置别改：`profiles/web` 的 `link:` 仍是 `../../../projects/MyAI/...`，从 `~/.dsh/profiles/web` 解析，即 `~/projects/MyAI/deepseek-harness`。
