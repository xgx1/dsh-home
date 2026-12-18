# AGENTS.md — DSH 全局规则（用户级）

- **Linux 本机服务端口（2026-12-15 迁移）**：DSH 10001、lizi DSH 10002、auto-router 10003/10004、dsh-view 10005、OpenViking 10006、CBM 10010、zvec 10009；总入口 http://127.0.0.1:10000/ 。Windows 侧 web 仍是 3080，auto-router 已统一到 10003（2026-12-15 修复）。
- **两台机器共用 main 的路径约定（2026-12-15）**：`profiles/web/package.json` / `nub.lock` 里的 `link:/mnt/Storage/projects-legacy/MyAI/...` 是唯一一份（Linux 权威）；Windows 靠目录联接 `C:\mnt\Storage\projects-legacy` → `C:\Users\Admin\Project` 解析同一串路径（不改文件、不改 lock）。Windows 独有的配置差异只放 `profiles/web/cordis.patch.windows.toml`，由 `dsh-web-launch.ps1` 以 `--patch` 传入（当前：disabled 掉 Linux 专用的 `dsh-view-panel`）。**`--patch` 是启动器顶层选项，必须写在 app 参数之前**：正确写法 `dsh web --patch <file> --no-open`；写成 `dsh web --no-open --patch <file>` 会被 web app 解析成 `error: unknown option '--patch'`，web 起不来（2026-12-15 事故）。改共享文件时两边都能用就算对；平台差异一律进覆盖层。

只放**任何工作区都成立**的规则；工作区特有的路径与仓库事实（DSH 检出在哪、dsh-extensions 的 submodule、install-skill.sh 用法）落在各自工作区的 AGENTS.md。

## 修改位置

- **改动默认提交并推送**：`~/.dsh`、`dsh-extensions` 与其 submodule 提交后直接推 origin（submodule 先推，再推上级），不必每次再问。（2026-10-17 用户指示）submodule 改动在各自目录里提交，上层只保存指针。
- **`~/.dsh` 本身是 git 仓库**（`main` → `xgx1/dsh-home`，公开），只跟踪配置层：`AGENTS.md`、`settings.yaml`、`.agent-presets/`、`profiles/*/` 的 composition 与 lock、启动脚本。**密钥（`.credentials.yaml`/`.env`）与运行时数据（`sessions/`、`storages/`、根 `skills/` 软链）永不入库**——新增跟踪内容前先读 `~/.dsh/README.md` 的排除清单与「只锚根目录」陷阱。
- **只有一个 DSH home：`~/.dsh`（`main` → `xgx1/dsh-home`）**。（2026-12-13 用户指示：分支太杂，收敛成一条线）曾并存的 `~/.dsh-dev`（dev 分支）、`~/.dsh-desktop`（desktop 分支）连同 `dsh-web-dev` / `dsh-web-desktop` 两个实例、`deepseek-harness-dev` / `dsh-extensions-dev` 检出与它们的分支（含全部 `bak/*`）已删除，远端只剩 `main`（`windows` 分支已于 2026-12-13 退役，Windows 机也跟 `main`）。要隔离开发就临时 `git worktree add` 一个、用完删掉，别再建常驻的第二个 home。**`~/.dsh/profiles/node_modules` 共享层里指向 `deepseek-harness/apps/cli/node_modules/...` 的软链在改用 nub（hoisted 布局）后会失效**（表现为 `X did not activate` / `ERR_MODULE_NOT_FOUND`），用 `find ~/.dsh/profiles/node_modules -xtype l` 列出，改指到 `deepseek-harness/node_modules/@deepseek-ai/<name>`（第三方包指到 `deepseek-harness/node_modules/<name>`）。

## 并行与省 token 的默认做法（2026-12-15 保守档）

不装新插件、不改宿主，靠调用方式拿收益：

- **读**：同一 `run_code` 里独立的读/检索用 `Promise.all` 并发；多文件优先 `lean_read_many`（自带首尾保留与字符上限），别一个个 `read` 把全文灌进上下文；已读过的内容不重复读。
- **命令**：互相独立的 shell 命令（git、构建、抓日志、探测）别串行 `await`——用 `tools.bash({ run_in_background: true })` 一次全发出去，再 `job_output({ wait: true })` 收；只有真有数据依赖的才串行。大输出重定向到 `~/.dsh/tmp/*.log`，需要时只读尾部。（2026-12-15 实测：3 条 1.5s 命令并发总耗时 1.76s）`dsh-ptc-lean` 注入的「命令保持顺序」约束的是有依赖或写操作；这里指互不依赖的只读/探测命令，启动动作仍按顺序发出。
- **输出**：命令 stdout、JSON、日志在 `run_code` 程序里筛完再 `inspect`，只打印结论、命中行、计数与产物路径。
- **边界**：需要看全文才能判断的（安全审计、契约核对、逐行 diff）照旧读全；省的是重复读与无关输出。上下文压缩交给宿主 `dsh-ptc-lean` 按阈值自动做，不回头改写已发出的历史、不手工重述长上下文。

## 模型报错与交接

- **模型侧报错不要自己扛**（2026-12-09 用户指出）：`prefill_cap_refused`、429 限流、402 额度用尽，或同一席位按退避阶梯重试约 1 分钟仍无输出，就停止在当前模型上继续——立刻把活交接给更高档位模型。不要原地指数退避、不要降档硬做、不要把「等它自己好」当策略：这类错是上游容量/额度问题，本地改参数改不好。
- 交接顺序：① `workflow` 的 `agent(prompt, { provider, model })` 指到更高档位模型，prompt 里写清当前进度、剩余待办、证据文件绝对路径；② 指不动模型时（`subagent-model-selection-settings` 的 `allowedModels` 只放了 `open-design-go-2 / deepseek-v4.1-flash-eco`，扩它要改 `profiles/web/cordis.patch.toml` 并重启 `dsh-web`）写一份交接文档（`handoff` 技能）交给用户在 GUI 新开会话、自己选高档位模型；③ 交接前一句话说明换谁、为什么。
- 交接完别重复劳动：接手方按交接文档干活，原会话只补它没覆盖的部分或等确认。

## 每个工作区能看到什么（按项目治理已停用，2026-11-24）

**停用原因与现状**：新会话区那个「配置: N」chip 与设置页的「技能 / MCP / 工具配置」总览已去掉——`agent-configs` 与 `ui-agent-config` 两行在 `profiles/web/cordis.patch.toml` 里 `disabled = true`（宿主侧先停，客户端 inject 的 `remote.agentConfigs` 随之消失，必须一起停）。个人层 `skill-filter.yaml`（`allow: []` 全禁）也已移走——**它和设备停治理是配套的**：技能只靠 agent-configs 放行，留着全禁层等于一个技能都不给。现状是所有工作区一律看到全部技能、全部 MCP、全部工具，没有白名单，也没有「未列入就不给」。

**遗留（2026-12-04 已删除）**：`~/.dsh/agent-configs.yaml`、`~/.dsh/bin/agent-configs.py`、`~/.dsh/bin/audit-agent-configs.py` 已按要求从仓库移除——治理停用后它们没人读。不要为了「让模型看见某技能」去改它，也不要再造 `skill-filter.yaml`。要恢复治理：删掉 `profiles/web/cordis.patch.toml` 里 `agent-configs` 与 `ui-agent-config` 那两条 `disabled = true`，同时把个人层 `allow: []` 放回去。

## 会话产物落点（临时文件）

验证 / 构建 / 抓日志的**重定向一律写绝对路径**，产物落 `~/.dsh/tmp/` 或 `/tmp/`，禁止裸文件名：

- 对：`nub run test > ~/.dsh/tmp/snap-verify.log 2>&1`
- 错：`nub run test > snap-verify.log` —— shell 的 cwd 若是 `$HOME`，文件就落在用户根目录（2026-11-14 首面上堆了 9 个 gate 日志，就是这么来的）

`TMPDIR` 只管程序自己调 `mktemp`，管不了 shell 的 `>`。`~/.dsh/tmp/` 用完自己清。

## 浏览器

- **ego 跑共享 profile**：挂用户日常 Helium 的同一个进程（`--remote-debugging-port=9222`，故 Helium 须经桌面图标 / `helium-browser` 启动）；`egoBin` = `~/.local/share/ego-lite-runtime/bin/ego-shared.mjs`（直接探 9222，不再经 10012/socat，也不分 B 站专用实例——2026-12-15 用户要求完全使用日常 Helium）。**不要**跑 `ego-browser --stop`、也不要把插件的 `idleTimeoutMin` 打开——共享模式下两者都会关掉用户自己的浏览器。
- **ego 不许抢用户前台**：CDP 层已丢弃 `Target.activateTarget`、新 tab 用 `background: true`（`EGO_ALLOW_ACTIVATE=1` 放行），补丁清单在插件 runtime 的 `PATCHES.md`。**ego 运行时重装 / 插件更新后补丁会丢，要重打**；验收：`niri msg focused-window` 记标题 → 跑一次 `ego_navigate`/`ego_snapshot` → 标题应不变。 **2026-12-16 补**：页面脚本自己开的 `target=_blank` / `window.open` 新标签是 Chromium 直接激活的（不走 CDP `activateTarget`），由 `runtime/ego-linux/src/popup-guard.mjs` 监听 `Target.targetCreated`（`openerId` 是 agent 的 tab）后约 50ms 把用户原来可见的 tab 切回（可见 tab 用 `document.visibilityState`/`hasFocus` 探测，别信 `/json/list` 顺序）；验收要再加一条 `window.open` 用例。
- **访问网页优先用 ego**：`ego_navigate` → `ego_snapshot` → `ego_click`/`ego_fill` 在用户自己的窗口里真开一次（登录态、Cookie、人机验证都在那里）；`web_search` 只做找线索，`curl`/Playwright/CUA 退居备选。

## 后台窗口控制

操作另一批 GUI 应用（Unity、Unreal、浏览器、.NET）或改这套 scoped 输入能力时，先加载技能 `background-window-control`；命令、坑与证据都在技能里。硬约束：

- 能力只存在于 niri fork（`/mnt/Video2/System/repos/niri`，分支 `scoped-input-poc`）；上游 `niri` 包已卸载，生产桌面自 2026-11-05 起跑 fork。
- **重启 `niri.service` 等于重启整个桌面会话，动手前先问用户**。救急的 `niri-fallback.service` 已于 2026-12-04 删除——它指向的 `/usr/bin/niri`（上游包）早就不存在了，按了必然失败；真是合成器起不来，就从 `/mnt/Video2/System/repos/niri` 用 `target/release/niri` 手工起一个 TTY 会话。
- waybar 由 `waybar.service`（`Restart=always`）托管；不要改回 while 循环（会被 reparent 到 systemd --user，桌面重启后不退出，每会话多一个 bar）。
- 回归夹具在 `/mnt/Storage/projects-legacy/MyAI/.scratch/background-window-control/regression-visibility`（`python3 cycle.py 1 smoke.py` 自检）。
- 红线：只清理自己起的进程；禁止 `pkill -f`；不读剪贴板；不把未定向的键鼠发进当前会话。

## 会话监察（dsh-guard）

本机同时跑多个会话（GUI 里开着的、后台 teammate）。`~/.dsh/bin/dsh-guard.py` 每分钟由 `dsh-guard.timer` 扫 `~/.dsh/sessions/*` 的新 tool call 与主机状态，命中就追加 `~/.dsh/guard/findings.jsonl` 并给桌面发 critical 通知；**只读**：不写会话、不杀进程、不改别人的东西。

- 规则表就是脚本里的 `RULES` 与 `prod_repo_actions()`（改规则改那里，别在别处拷贝）：生产检出里的 git 写与构建/测试（**编辑文件与 `nub install` 自 2026-12-04 起放行，不再报**）、重启/停 `dsh-web`/`niri`/`waybar`、`pkill -f`、`kill -9 -1`、`pacman` 动 niri、`hyprctl`、往 `~/.dsh/skills` 写实体文件、碰 `.credentials.yaml`；主机侧盯 `dsh-web`/`niri` 的 MainPID、waybar 实例数、niri socket 数、niri 包与 `/usr/bin/niri` 是否回来。
- 读法：`dsh-guard.py status | report -m <分钟> | since -m <分钟>`，或 `journalctl --user -u dsh-guard -f`。命中 ≠ 违规，按 severity 人判；用户批准的动作也会被记录（带 session id），别当成别人的错。

## 其他桌面观察（dsh-desktops + dsh-view）

`~/.dsh/bin/dsh-desktops.py` 发现并盯着「别的桌面」，`dsh-view.py` 在 http://127.0.0.1:10005/ 展示（看进度、可直接接手）；由 `deploy/install-systemd-units.sh` 装成 `dsh-view.service` 与 `dsh-observe.timer`（每分钟）。

- 三类：① agent 桌面（配置在 `~/.dsh/agent-desktops/<key>/`，label 取 `desk.json` 的 workspace）；② 别的嵌套环境（配置在别处，label 取目录名；与其它桌面共用 `/run/user/1000`，靠 pid 自己的 socket 认）；③ 裸 `Xvfb :N`（防御路径，本机已无 Xvfb，容器里的不算）。
- **每个桌面从自己 IPC socket 名认 wayland**（`niri.wayland-3.<pid>.sock` → `wayland-3`）；不能取进程环境里的 `WAYLAND_DISPLAY`——嵌套 niri 的那项指向生产合成器。
- 采集：整屏 grim 到 `~/.dsh/watch/desktops/<key>/shots/`，每窗用 fork 的 scoped-shot 单独抓（不动剪贴板、别的工作区也抓得到）；索引 `watch/desktops.json`，截图超 1 GiB 自动裁。
- 接手：`dsh-desktops.py action <桌面> focus-window|type|key|click ...`；agent 桌面走 agent 座位，**嵌套回归环境只看不控**（`Mod+U` 过去直接操作），裸 X 走那台 X 自己的 XTEST。
- 只读边界：除面板上明确的按钮外，采集侧不改任何桌面状态；别人的会话、窗口、剪贴板一律不碰。

## agent 桌面

按工作区共用一个嵌套 niri 桌面（生产合成器的 Wayland 客户端，走真 GPU）：key = 工作区根目录 md5 前 8 位（`ws-xxxxxxxx`，向上找 `.git`/`AGENTS.md`/`.dsh`；git worktree 归一到主仓根；`$HOME` 不是工作区，钩子直接 fail-closed 不建桌面）。钩子把每条 bash 命令的 `WAYLAND_DISPLAY`/`DISPLAY`/`NIRI_SOCKET` 指过去，**GUI 默认就在这里起**（含 UE/Unity），桌面窗口停在生产 `ue` 工作区、不抢人的焦点。

- **例外，优先级最高：用户说「打开程序」「我来验收」「我自己看/自己点」时，一律开在生产桌面并聚焦**（2026-12-06 用户明确指示：他要的是打开到他的桌面上，不是 agent 桌面）。做法：`env -u AGENT_DESKTOP WAYLAND_DISPLAY=$PROD_WAYLAND_DISPLAY DISPLAY=$PROD_DISPLAY NIRI_SOCKET=$PROD_NIRI_SOCKET setsid nohup <命令> >日志 2>&1 &`，起来后 `prod-niri msg action move-window-to-workspace --window-id N --focus false ue` → `fullscreen-window --id N` → `focus-window --id N`，把窗口摆到用户眼前。agent 桌面只留给不需要人看的跑图/自动化/批处理。
- 机制（2026-12-17 P0-1 起）：`dsh-web.service` 用 `/usr/bin/env -u BASH_ENV %h/.dsh/dsh-web-launch.sh` 启动；launcher source `~/.dsh/bin/prod-desktop-env.sh` 固定生产桌面（`WAYLAND_DISPLAY=wayland-1`、`DISPLAY=:0`、活着的 `niri.wayland-1.*.sock`，缺就 fail loud 退出 3 由 systemd 重试），然后才 `export BASH_ENV=~/.dsh/bin/agent-shell-env.sh` 再 `exec dsh web`（只给 tool-bash 子进程）。旧 drop-in `~/.config/systemd/user/dsh-web.service.d/agent-desktop.conf` 已删。
- 回收（2026-12-17 P1-6）：无窗口且 idle > 15 分钟 → 收；有窗口继续保活但最长 2 小时；LRU 软上限 16 个（只淘汰空闲 > 5 分钟且无窗口的，活跃的不杀）；死在盘上的桌面目录 24 小时后清；supervise 退出时对进程组 TERM→KILL，连带回收 `xwayland-satellite`/`niri-spawnserver`。
- 管理：`agent-desktop.py list | up [--key K] | down [--key K|--all] | env | run -- <命令> | prune`。人的桌面用 `prod-niri` / `prod-xdo` / `prod-grim` 或 `PROD_*` 变量；`niri msg` 不带前缀 = 自己的桌面。systemd 单元与 niri `spawn-at-startup` 拉的程序仍在生产桌面。
- **GUI 工具（2026-12-17 起）**：`all` / `task-exec` / `task-console-global` / `task-console-project` 预设都挂 `dsh-scoped-input`（不依赖 computerUse 单例，可并发），工具：`desktop_list`、`window_list`、`window_info`、`window_shot`、`window_pin`、`window_unpin`、`seat_input`。默认 `desktop=auto` = 当前会话的 agent 桌面，`desktop=prod` 显式才碰生产（读窗口列表/截图/输入都重新校验 socket/pid，失败不回退）；不暴露 clipboard/bring_to_front/kill_app。探针稳定安装目录 `~/.local/lib/agent-seat-probe/bin`（`~/.local/bin` 有软链）。
- **接管输入只走 agent 座位**：优先用 `seat_input`（自动先 `scoped-target` 钉住指定窗口再 `agent-seat-probe agent-0 ...`）；手工等价：`scoped-target <窗口 id>` 钉住，再 `agent-seat-probe agent-0 click|text|keys ...`（坐标是钉住表面的千分数；非 ASCII 不要靠本工具，中文自动 `wl-copy` + `ctrl+v`）。**别用 `wtype`**：它按注册表顺序绑最后一个 seat，哪天绑到 `seat0` 就打进人的窗口。
- 需要物理 GPU 会话（VR/OpenXR 预览、独占全屏、GPU 基准）才回生产桌面：`AGENT_DESKTOP=0 <命令>`，`^UnrealEditor$` 窗口会被投到 `ue`（`Mod+U`）；其他 GPU 程序自己搬：`prod-niri msg action move-window-to-workspace --window-id N --focus false ue`。
- 兜底与禁忌：钩子拉不起桌面时 **fail-closed**——清空 `WAYLAND_DISPLAY`/`DISPLAY`/`NIRI_SOCKET` 并在 stderr 告警，绝不退回生产桌面；cwd 在工作区根是 `$HOME` 时导出 `AGENT_DESKTOP=0` 不建桌面。不要用 `NIRI_SOCKET=$PROD_NIRI_SOCKET ...` 把程序塞进生产桌面；已开错桌面的窗口不会自动搬。
- 看 `ue` 里的窗口只抓单窗（`scoped-shot <window-id> <路径>` 或 `window_shot`），不要整屏 grim（会切走人的视图）；`open-focused false` 已能压掉客户端的 activation 请求，但没命中规则的窗口仍会抢焦点。

## 重启与会话库运维（2026-12-11）

- **重启 web 实例不再询问用户**（2026-12-11 用户指示：以后自动重启即可）。改完配置/插件就直接
  `~/.dsh/bin/dsh-all-restart.sh [unit]` 重启并验证生效，不再停车等授权；仍然要先问的只有 `niri.service`
  （等于重启整个桌面会话）和 `dsh-db-maintain.sh` 真跑（会停实例并删旧会话）。
- **Windows：本机服务有两个计划任务**（都是“登录自启 + 5 分钟独立 TimeTrigger 看门狗”，启动器都是幂等的）：
  `dsh-web`（3080，`dsh-web-launch.ps1`）与 **`dsh-auto-router`（10003，`bin/auto-router-launch.ps1`）**。
  后者是 DSH 默认 provider `auto-router` 的本机路由（`llm-pi-ai` → `http://127.0.0.1:10003/v1`，模型 `auto/auto-bg`，
  池内是本机的 `ark` key）；它没跑起来时，GUI 里的表现是「API 池」页报连接失败、发消息发不出去。
  重装/修复：`deploy\windows\install-dsh-auto-router-task.ps1`；体检：`curl http://127.0.0.1:10003/status`；
  日志：`~/.dsh/logs/auto-router.log`。配置分两份（`bin/auto-router.json` 是 Linux、`bin/auto-router.windows.json` 是本机）。
- **Windows：脚本与计划任务一律 `pwsh.exe`（PowerShell 7，scoop 装的），别再写 `powershell.exe`**（2026-12-13 用户指示：彻底不用系统自带 5.1）。5.1 卸载不掉（`powershell.exe` 是 Windows 组件，删了系统更新和第三方安装器都会炸；本机也没有 PowerShell 2.0 可选功能可关），所以「彻底」只能做到「本机没有任何东西去调它」：两个计划任务的动作、`restart-dsh-web.ps1` / `build-and-restart-web.ps1` 的子进程入口都已是 `pwsh.exe`，Start 菜单两个 5.1 快捷方式已删（`PowerShell Core.lnk` 留着）。Win+R 里敲 `powershell` 仍会开 5.1 —— 除非把 `powershell.exe` 影子化，那会改坏第三方安装器，不做。
- **Windows：重建 harness 之后必须重启 dsh-web，而且判据是「宿主代次 == 磁盘产物」**（2026-12-13 事故）。
  用 `~/.dsh/bin/build-and-restart-web.ps1`（构建 → 预检 → 重启 → 校验）；只改配置层用 `-SkipBuild`，
  只想先看新配置能不能上用 `-NoRestart`，只查在跑的宿主用 `-VerifyOnly`。**不要 `nub run build` 完事**：
  长驻宿主把 Host 代码与客户端插件图缓存在内存里，构建不换它，页面就会报
  `web boot: N required entries did not activate` / `require("react/jsx-runtime") missed the module table`
  （看着像插件坏了，其实只是老进程发老图）。**“3080 有响应”和“页面能开”都不是判据**：
  前者旧进程也满足，后者 provider 端口不通也满足——判据是 release 相等、98 条广告 URL 全 200、
  provider 端口/键在。完整取证与预检四项：`~/.dsh/HANDOVER-2026-12-13-web-build-release-drift.md`。
- **改完插件/配置就自己重启并自测，别问**（2026-12-12 用户指示）：重启完在 GUI 里开一个**空白模式**会话跑一次实测（`run_rust` 一条 ops 建/改/删/跑），拿 `~/.dsh/sessions.db` 的 `request/header` 与 `system/message` 核对模型实际看到的东西，再回报。重启会断当前会话，用 `systemd-run --user --on-active=25s` 延时触发，回复先发出去。
- **重启 web 实例用 `~/.dsh/bin/dsh-all-restart.sh`**（默认 `dsh-web`，可传 unit 名）。
  它会把自己再入到 `systemd-run --user` 的独立 unit 里再动手，跑完写 `~/.dsh/logs/dsh-all-restart.log`（端口就绪、`is-active`、`did not activate` / `timed out waiting for` 计数、zvec 是否 ready）。
  **不要再用「写 `/tmp/dsh-all-restart.sh` + `setsid nohup`」那套**：`setsid` 只换进程组、换不掉 cgroup，脚本仍在会话的 transient scope 里，自己的 `systemctl --user restart` 会把它一起回收 —— 2026-12-11 13:55 就是这么演的：日志只剩 `rsync paused`/`rsync resumed`，用户端表现为「dsh 全崩」。
- **会话库体检/回收：`~/.dsh/bin/dsh-db-maintain.sh --dry-run`** 先出统计（只读、不停服务），确认后直接跑（真跑会停实例 → 按 `--keep-days`（默认 30）删旧会话 → `VACUUM` → 把 `session-search.db` 轮换成 `.bak-<ts>` 让 FTS 按现存会话重建 → 重新拉起）。
  2026-12-11 体检：`~/.dsh/sessions.db` 5.4G / 1927 会话 / 172 万 events，`freelist_count=0`（纯 VACUUM 一点不回收，必须先删）；保留 30 天可回收约 1.5G。
- **zvec-grep 冷启动**：启动脚本会 `source ~/.dsh/bin/zvec-warm.sh && dsh_warm_zvec`，在 MCP 客户端起来前用 `zg --server on`（幂等）预热共享 daemon（`flock` 排队、失败不阻塞启动）。
  原因：2026-12-11 会话冷启动时三实例同时抢 daemon，机器刚起来时超过 zg 自带的约 20s 预算，连打 5 次 `Error: timed out waiting for zvec-grep server to start`，语义检索/托管 rg 约 80s 不可用。手动体检：`zg --server status --check-ready`。

## 磁盘回收（附件孤儿 / tmp / 残留模型，2026-12-11）

- 工具：`~/.dsh/bin/dsh-disk-gc.mjs`（默认 dry-run；`--apply` 才删；`--tmp-days N` 默认 7，`--min-age-hours N` 默认 2）。
  定时：`dsh-disk-gc.timer` 每周日 04:30（`Persistent=true`，错过开机补跑），unit 源在 `~/.dsh/deploy/systemd-user/`，用 `deploy/install-systemd-units.sh` 部署。
- **附件是内容寻址且上游没有 GC**：`attachments/v1/{objects,file-objects,files,request-images}/<前2位>/<sha256>`（`packages/attachment/attachment-local` 只有写入路径）。所以只按「剩余会话的 events 里还提不提得到这个 sha256」判孤儿，且要求 mtime 早于 2h；任一 home 的 `sessions.db` 读不出来就整体 fail closed。扫 114 万条 events 约 25s。
- 2026-12-11 首次回收：附件孤儿 4928 个 1496MB、tmp 超 3 天 2271MB、`speech-to-text/sensevoice` 模型 230MB，合计 4.0G（`/` 可用从 174G → 178G，加上会话库 VACUUM 的 1.9G）。
- `~/.dsh/tmp` 里的构建产物按 mtime 过期即可（2026-12-11 剩 3.1G 是两天内的 MoonVR/park 产物，故意留着；`dsh-web-launch.sh` 另有一条只清 `dsh-workspace-changes-*` 的老人工规则）。

## 表达与决策默认规则（2026-12-14）

- **说人话（默认自动触发，`speak-human`）**：
  - 平时默认走**程序员模式**：结论先行、因果直说、禁官腔黑话（收口/闭环/抓手/赋能/兜底/颗粒度等），删掉纯防御废话；涉及改代码、跑命令、排障、调研交付时**必须如实区分已验证、仅读源码推断、未实跑项**（任务台执行/测试/验收会话按 task-exec 预设例外：最终答复不输出结论/总结等收尾段，汇报只通过 `task_report` / `task_acceptance_submit` 提交）。
  - 用户说「讲给外行听 / 普通人能懂 / 给非技术人看」时切到**普通人模式**（零术语开局 + 一次只讲一件事 + 1 个生活例子）。
  - 用户说「说人话 / 没听懂 / 太绕了 / 再简单点」时按 `speak-human` 救火重讲（不加新概念）。架构/流程复杂或对比表超 4 行 3 列时，优先联动 `visual-explainer` 出单页 HTML 图解。
- **选项光谱（开放决策默认自动触发，`option-spectrum`）**：
  - 开放方案设计、技术选型、架构/排障多路线取舍或用户问「怎么选 / 给几个方案 / 还能怎么做」时，按 `option-spectrum` 给出「保守 → 常规 → 激进 → 极端」3–4 档对比，末尾明确表态推荐哪一档并由用户拍板。
  - **极端度越高、利弊写得越细**：极端档必须跳出默认前提（含“不做/直接砍掉”等减法思路，但严守数据与安全红线），且必须写全 6 项（收益天花板、最坏翻车后果、隐含前提、可逆性与回滚成本、二阶副作用、止损底线/退出信号）。
  - 按需联动 4 个精选思维技能：`thinking-first-principles`、`thinking-pre-mortem`、`thinking-reversibility`、`thinking-second-order`。
  - **防啰嗦护栏**：单一事实查询、明确单步指令或已拍板执行阶段**不触发**选项光谱，直接干活。
