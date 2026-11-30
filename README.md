# ~/.dsh — DSH 配置层仓库

本仓库把 DSH（DeepSeek Harness）的**用户级配置层**纳入版本控制，便于在多台设备之间同步。
它 **不是** 一个自包含的安装：`~/.dsh` 是寄生在若干项目仓库之上的配置层，恢复一台新设备需要先备好这些依赖（见 [新设备恢复](#新设备恢复)）。

## 什么进仓库，什么不进

跟踪的是「换台机器还该保持一样」的东西：

| 路径 | 内容 |
|---|---|
| `AGENTS.md` | 用户级全局规则，每个新会话启动时注入 |
| `settings.yaml` | 模型路由、权限预设、压缩策略等全局设置 |
| `.agent-presets/` | 自建 agent preset 文件（只剩 `simple`；当前 harness 已不再加载该目录，只作存档） |
| `profiles/{web,headless}/` | 各 profile 的 composition：`cordis.toml` + `cordis.patch.toml` + `package.json` + `nub.lock` + `.npmrc` |
| `dsh-env.sh` / `dsh-web-launch.sh` | 启动脚本，被 `dsh-web.service` 调用 |
| `keys.example.yaml` | 凭据模板（**只有键名与格式说明，没有值**） |

不跟踪、且**永远不该**进仓库的：

| 路径 | 原因 |
|---|---|
| `.credentials.yaml` | 17 个 API key，多数明文。跨设备靠 `keys.example.yaml` 重建 |
| `.env` / `**/.env` | 本机环境层，本身就构成一份凭据 |
| `sessions/` `attachments/` `cache/` | 纯本机运行时数据（~190MB）。`sessions/` 目录名按项目路径编码，换设备即失效 |
| `storages/` `task-manager/` | 全是本机绝对路径的本机状态，跨设备会互相覆盖 |
| `skills/` | 根目录下的 337 条**全是软链**（数量随源仓变化，别当常数），由 `dsh-extensions/install-skill.sh` 从仓库外部生成。注意 `.gitignore` 里写的是 `/skills/`（锚定根目录）——`.agent-presets/*/skills/` 是 preset 自带的技能，属于要跟踪的内容，别把它一起吞掉 |
| `bin/hypr-place` `evolve/` | 本机专属（前者依赖 Hyprland；后者含 `rubric.key`）。`bin/` 已按 `bin/*` 整体忽略，只反选上面两个可移植脚本 |
| `profiles/*/node_modules/` | 依赖产物，靠 `nub install` 重建 |

判断标准只有一条：**这台设备独有的状态，不属于这个仓库。**

## 依赖：`~/.dsh` 恢复不了的东西

`profiles/web/package.json` 里 7 个依赖全是 `link:` 绝对路径，全部指向 `~/projects/MyAI/dsh-extensions/`（含 `dsh-dracula-theme`；`node_modules/` 里另有 `dsh-onedark-theme` 是旧残留，不在依赖表内）：

```json
"@changfenhuang/dsh-genui": "link:/home/sx/projects/MyAI/dsh-extensions/vendor/dsh-genui"
```

因此恢复顺序必须是**先项目、后配置**。新设备需要：

1. `~/projects/MyAI`（含 `dsh-extensions`，其下 `vendor/` 与 `skills/` 是 git submodule，共 17 个）
2. `/mnt/Video2/ps-tool`（`install-skill.sh` 的技能源之一：`.dsh/skills/`；2026-11-17 起 `update-app` 已并进它）
3. DSH 本体检出 `~/projects/MyAI/deepseek-harness` 与 `~/.local/bin/dsh`

## 新设备恢复

```bash
# 1. 先备好上面「依赖」一节的三个仓库，并初始化 submodule
cd ~/projects/MyAI/dsh-extensions && git submodule update --init --recursive

# 2. 取回本仓库（若 ~/.dsh 已存在，先保证它与远端一致）
cd ~/.dsh && git init -b main && git remote add origin https://github.com/xgx1/dsh-home.git
git fetch origin && git checkout -f main

# 3. 重建 profile 依赖（link: 指向刚备好的 dsh-extensions）
cd ~/.dsh/profiles/web && nub install
mkdir -p patches        # 空目录不进 git，但组成需要它存在

# 4. 重建技能软链（当前 337 条，指向 dsh-extensions/skills/）
~/projects/MyAI/dsh-extensions/install-skill.sh

# 5. 重建凭据（三选一，优先级从高到低）
cp ~/.dsh/keys.example.yaml ~/.dsh/.credentials.yaml && chmod 600 ~/.dsh/.credentials.yaml
#    然后填入真实值；或直接用 dsh 配置界面逐个保存；或用启动环境覆盖：
#    DEEPSEEK_API_KEY=… dsh web
```

`chmod 600` 不是可选项：POSIX 上 DSH 会拒绝加载任何其他用户可读的凭据文件。

## systemd 用户单元（同样不在仓库里，靠部署脚本落地）

`~/.config/systemd/user/` 不受任何 git 管理，但这些服务是生产实例与 MCP 的前置。
权威副本在 **`deploy/systemd-user/`**，用脚本落地：

```bash
~/.dsh/deploy/install-systemd-units.sh --dry-run   # 先看会做什么
~/.dsh/deploy/install-systemd-units.sh             # 写入 + daemon-reload + enable
~/.dsh/deploy/install-systemd-units.sh --start     # 部署后启动 dsh-web
```

| unit | 作用 |
|---|---|
| `dsh-web.service` | DSH 生产实例（3080），同时**拉起全部 MCP 子进程** |

unit 里**没有任何密钥**——`dsh-web-launch.sh` 会 source `dsh-env.sh`，把 `.credentials.yaml`
的 `*_API_KEY` 注入启动环境。所以本仓库可以公开，而密钥仍只在各设备本地的凭据文件里。
## MCP 前置依赖（配置同步 ≠ 那台设备能用）

`profiles/web/cordis.patch.yml` 里的 MCP 条目（cbm / ue / playwright）**随本仓库同步**，
但每条 `stdio` 型 MCP 都要**在设备上有那个命令**，否则 DSH 会静默跳过它（配置里带着
`failOnStartupError: false`），表现为"工具凭空消失"而没有任何报错。新设备需要另行安装：

| MCP | 命令 | 安装方式 | 本机版本 |
|---|---|---|---|
| cbm | `codebase-memory-mcp` | `uv tool install codebase-memory-mcp` | v0.10.8 |
| playwright | `playwright-mcp` | `npm i -g @playwright/mcp`（软链到 `~/.local/bin`） | 0.0.80 |

装完用 `command -v <命令>` 逐个确认，再重启 `dsh-web.service`（MCP 子进程由它拉起）。
`http` 型（如 `mcp-ue` 的 `127.0.0.1:8000`）不依赖命令，依赖那台设备的服务在跑。


## OpenViking 记忆后端（本机，`127.0.0.1:1933`，三个 DSH 实例共用）

`~/.openviking/` 不在本仓库（配置与数据都在设备本地）。要点：

- **unit**：`openviking-server.service`、`openviking-auto.{service,timer}`（每 30 分钟自动挂载只读 MCP + 补提交闲置会话）、
  `openviking-compile-merge.timer`（每周偏好归并）、`llama-rerank.service`（重排）。权威副本都在 `deploy/systemd-user/`。
- **模型**：`ov.conf` 的 `vlm` 与 `rules.compiler` 走 ark Agent Plan —— `https://ark.cn-beijing.volces.com/api/plan/v3`、
  `deepseek-v4.1-flash-economy`、`${ARK_API_KEY}`（在 `~/.openviking/env`，600）。2026-11-30 从 open-design-go 切来：
  后者 coding plan 余额耗尽（402 `insufficient_balance`，`reset_at` 2026-12-05），会让记忆抽取与归档摘要全线失败。
- **重排**：`llama-rerank.service` 用 CPU 版 llama.cpp 服务 bge-reranker-v2-m3 Q8_0（模型在 `~/.openviking/models/`）。
  llama.cpp 的 `/v1/rerank` 返回原始 logit（可为负），所以 `ov.conf` 的 `rerank.threshold` 设成 `-1000`
  —— 只按排序生效、不按 0.1 过滤；换成分数归一化的重排服务后再改回 0.1。
- **tool env**：重装走 `deploy/install-openviking.sh`（`--check` 只校验 SDK 是否支持 `edit_source`）。
  必须带 `[bot,local-embed]` extras：缺 bot 服务起不来，缺 local-embed 向量检索全挂。
- **编译技能**：5 个示例装在 `viking://user/default/skills/`；批量验证用 `~/.openviking/bin/verify-compile-skills.py`。
  两个「会话型」技能（daily-report / ov-session-report）要的是**本地 .jsonl 目录 + 每条消息带时间戳**，
  而 `ov compile` 的输入只能是 viking:// 资源、且拒绝 provider 专有 args ——
  所以先用 `~/.openviking/bin/export-sessions.py` 把会话导成 `~/.openviking/exports/sessions/YYYY-MM-DD.jsonl`
  （含 timestamp/role/text/session_key），再 `ov add-resource <目录>` 导入并当作 `from`。
  其中 daily-report 实测跑通（8 篇日报 / 816 秒）；ov-session-report 的交付形态与 compile 的 map/reduce
  契约不匹配，三次尝试都 COMPILE_INCOMPLETE，只作普通技能用。细节见 `~/.openviking/exports/README.md`。
  `daily-report` 与 `ov-session-report` 这两个「会话型」技能要的是本地 `.jsonl` 目录或带时间戳的来源，
  而 `ov compile` 又不接受 provider 专有 args —— 它们在本机不能作为 compile 任务使用（
  knowledge-graph / knowledge-distillation / llm-wiki 三个已验证可用）。

## 凭据机制备忘

`~/.dsh/dsh-env.sh` 把 `.credentials.yaml` 里所有 `*_API_KEY` 导出到启动环境——所以本机走的是
`dsh-web-launch.sh` → `dsh-env.sh` → 环境变量这条路径。DSH 自身的查找优先级是：

1. **启动环境**（`DEEPSEEK_API_KEY=… dsh`）——只读，本次运行覆盖一切
2. **`.credentials.yaml`**（存储文件）——产品写入的目标
3. 项目 `.env`（`<cwd>/.env`）
4. `$DSH_HOME/.env`

格式硬约束：顶层只允许 `version` / `refs` / `records` 三个键，`version` 必须为 `1`，空值非法
（删除一个键是删掉整行）。未知顶层键会被**大声拒绝**而不是静默忽略——这正是「密钥不进仓库、
配置里只出现键名」能成立的原因。

## 维护约定

- 这个仓库跟踪 `~/.dsh` 的**根目录本身**，所以 `git status` 很容易被运行时噪音污染。新增任何
  跟踪内容前，先确认它不属于上面「不进仓库」的任何一类。
- 本机是**单检出生产环境**：`dsh-web.service` → `~/.dsh/dsh-web-launch.sh` → `deepseek-harness/`
  检出。改 `~/.dsh` 里的 composition 会被 DSH 热加载，改代码则可能影响正在运行的会话。
- 提交前自查：`git status --short` 与 `git diff --cached --stat` 里不应出现 `.credentials.yaml`、
  `.env`、任何 `sessions/` 路径。

## 多机：分支约定（Linux 权威 / `windows` 分支）

两台机器共用本仓库，但**只有 Linux（Arch）机器推进 `main`**。Windows 机器的检出常驻 `windows` 分支，
只承载平台差异：PowerShell 启动器、`link:` 绝对路径、profile lock、
按平台切换的工具行。

**更新方向一：Linux → Windows**（每次同步都从这里开始）

```powershell
cd "$env:USERPROFILE\.dsh"
git checkout main; git pull
git checkout windows; git merge main
```

**更新方向二：Windows → main**（Windows 上做出的通用改动必须回流，否则下次合并会把它当冲突）

```powershell
cd "$env:USERPROFILE\.dsh"
git checkout windows; git commit -am "…"; git push -u origin windows
git checkout main; git merge --no-ff windows; git push
```

判断标准：**只有「换平台就该不一样」的才留在 `windows`**；跨平台解析（`dshHomePath()`）、hook 分发器、
文档修正这类通用改动直接进 `main`。

**不要另建 `~/.dsh`**：新设备直接 `git clone https://github.com/xgx1/dsh-home.git ~/.dsh`，
或 clone 到别处再把 `DSH_HOME` 指过去。不要让 agent 自己建一个空 home、也不要手工拷一份配置——
两份 home 会各自漂移，合并时会丢凭据引用与 session 布局。

### Windows 侧恢复顺序

1. `git clone` 到 `%USERPROFILE%\.dsh`，`git checkout windows`。
2. 放 `.credentials.yaml`（不在仓库里；格式见 `keys.example.yaml`）。
3. `dsh plugin --profile web install`（`profiles/web` 的 `link:` 依赖需要 `dsh-extensions` 先 checkout）。
4. 计划任务用仓库里的定义装：`powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\deploy\windows\install-dsh-web-task.ps1`
   （任务定义 `deploy/windows/dsh-web-task.xml` 指向 `%USERPROFILE%\.dsh\dsh-web-launch.ps1`，日志落在同目录 `dsh-web.log`）。

### Windows 服务：计划任务 `dsh-web`（:3080）

- **装/修**：`deploy/windows/install-dsh-web-task.ps1`（先停旧实例、重注册、起一轮并验收 3080 在听）。
- **手动重启**：`bin/restart-dsh-web.ps1`。**不要**在 DSH 自己的会话里直接 `Stop-ScheduledTask` 再
  `Start-ScheduledTask` —— Stop 会把调用的 shell 一起杀掉，脚本死在 Start 之前，DSH 就再也不起来
  （2026-11-24 实况，掉了 12 分钟）。该脚本把动作交给 WMI 起的 worker（父进程 WmiPrvSE，不在任务进程树里）。
- **看门狗**：登录触发首启 + 独立 `TimeTrigger` 每 5 分钟重触发（`MultipleInstances=IgnoreNew`），
  任务被停/崩溃后最多 5 分钟自愈。**必须**是独立触发器：`<Repetition>` 挂在 `LogonTrigger` 上
  Task Scheduler 不注册（`schtasks /query /v` 的 `Repeat: Every` 是 `N/A`、`NextRunTime` 为空）。
- **验收**：`schtasks /query /tn dsh-web /v /fo LIST` 里 `Next Run Time` 有值、`Repeat: Every` 是 5 分钟；
  `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3080/` 返回 `401`（未带 token，属正常）。

### Windows 本机已知坑（2026-11-24 实测）

- **别把 `@deepseek-ai/dsh-cua-bundle` 加进 `profiles/web/package.json` 的 `dsh.profile.bundles`**：
  该 bundle（0.2.2-rc.3，platforms=`darwin|win32`）自带 `cua-provider-registry`（`@deepseek-ai/dsh-computer-use`）
  与 `cua-windows`，而本 profile 的 `cordis.patch.toml` 已经手插了 `computer-use` 与
  `computer-use-cua-native`（预设里还有一行 `cua`）—— 启动日志里必然出现
  `service "computerUse" has been registered` / `computer use provider "cua-driver-native" is already registered`，
  结尾 `dsh: warning: 2 entries did not activate`。真要用 bundle，得同时把 profile 里那几行按平台关掉
  （但预设内的 `cua` 行被关会让预设判 invalid、新会话起不来，所以 Windows 上先不要动 bundle）。
- **home 级 user patch 层只认 `cordis.patch.toml`**：启动路径是
  `resolveProfilePatchPath($DSH_HOME)`（TOML 优先），而 `dsh --dump-config` 走的是
  `homePatchPath()`（写死 `cordis.patch.yml`）。所以 `arkcli helper` 之类写出来的
  `~/.dsh/cordis.patch.yml` 在**真实启动时不生效**（只在 dump-config 里看得见），
  要改 home 层就改 `cordis.patch.toml`。
