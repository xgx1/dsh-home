# AGENTS.md — DSH 全局规则（用户级）

- 端口：DSH 10001 · auto-router 10003/10004 · dsh-view 10005 · OpenViking 10006 · CBM 10010 · XERJ 9200；总入口 http://127.0.0.1:10000/（Windows web 仍 3080）。其它见 ~/.dsh/README.md。
- 两台机器共用 main：profiles/web/package.json 的 link:/mnt/Storage/projects-legacy/... 是唯一权威路径，Windows 用目录联接解析；Windows 专属差异只放 profiles/web/cordis.patch.windows.toml，经 `dsh web --patch <file> --no-open` 传入（--patch 必须在 app 参数前）。

只放任何工作区都成立的规则；工作区特有事实写在各自 AGENTS.md。

## 修改位置

- 改动默认提交并推送：~/.dsh、dsh-extensions 及其 submodule（submodule 先推，再推上级）。
- ~/.dsh 是 git 仓库（main → xgx1/dsh-home），只跟踪配置层；密钥与运行时数据永不入库（排除清单见 ~/.dsh/README.md）。
- 只有一个 DSH home ~/.dsh；隔离开发用临时 git worktree，用完删。失效软链用 `find ~/.dsh/profiles/node_modules -xtype l` 查。

## 并行取全信息与 token 使用观（2026-12-18）

- 读：同一 run_code 内独立读/检索 Promise.all；不重复读同一份内容。
- 命令：互不依赖的只读/探测命令用 tools.bash({run_in_background:true}) 一次发出，再 job_output({wait:true}) 收；大输出重定向到 ~/.dsh/tmp/*.log，方便回看尾部与全文。
- 输出：run_code 里先筛出关键结果再展示；需要完整证据时保留到文件或汇报，不为少输出而丢证据。
- 边界：需看全文才能判断的照旧读全；上下文压缩交给宿主内置压缩（compaction-basic），重要结论写入 timeline / task_report / 文件，不依赖对话记忆。
- **Token 使用观（2026-12-18）**：鼓励大胆用足 token，不要为省 token 缩手缩脚。复杂任务要广泛检索、多方案对照、充分推演、逐项自检、写足证据与文档，产出更多过程与努力而不是精简。上下文预算不由你省：不因「怕费 token」跳过步骤、少读文件、省略验证或以摘要代替证据。大胆用 token 指推理、验证与产物的过程投入，不等于编造、不复核对或啰嗦用户答复——面向用户的答复仍按 speak-human 与既有规则（用户要求简洁时简洁；任务台执行会话按 task-exec 不写结尾总结）。

## 代码索引与检索（必须遵守）

- **只要不是小规模、单个文件的简单修改，动手前都必须调用 `load_group` 加载 `code-search` 上下文组。** 不要因为工具列表里还没看到代码索引工具就跳过，改用 raw grep/glob 扫全仓或凭记忆回答。
- `code-search` 是**一层门控**：`load_group(["code-search"])` 一次加载后，组内 XERJ 与 CBM MCP 工具全部直接可用（`toolLoading = "eager"`），无需按需二次 discovery；组内技能在下一轮进入技能目录。
- 分工：代码文本/语义搜索、定义、引用优先 **XERJ**（`127.0.0.1:9200`，`xerj.service`）；调用链、影响面、结构关系与架构优先 **CBM**（端口 10010，`codebase-memory.service`，UI 同端口）。两者对当前工作区自动 watch 增量索引。
- 只有确实属于小规模、单个文件的简单修改，才可以不加载 `code-search` 直接读/改该文件。

## 模型报错与交接

- prefill_cap_refused / 429 / 402 / 退避约 1 分钟无输出：停止在当前模型重试，立刻交接更高档位模型。顺序：① workflow 的 agent(prompt,{provider,model}) 带进度与证据路径；② 指不动模型就写交接文档（handoff 技能），让用户在 GUI 新开会话选模型；③ 先说明换谁、为什么。接手方按交接文档干，原会话不重复劳动。

## 会话产物落点

重定向与临时文件一律绝对路径到 ~/.dsh/tmp/ 或 /tmp/，禁止裸文件名；TMPDIR 管不了 shell 的 >；用完自己清。

## 浏览器

- ego 跑共享 profile 挂日常 Helium（--remote-debugging-port=9222）；egoBin=~/.local/share/ego-lite-runtime/bin/ego-shared.mjs。不要 ego-browser --stop，不要开 idleTimeoutMin（会关掉用户的浏览器）。
- ego 不许抢前台：CDP 丢弃 Target.activateTarget、新 tab background:true（EGO_ALLOW_ACTIVATE=1 放行）；补丁清单在插件 runtime/PATCHES.md，重装/更新后要重打；新标签由 popup-guard.mjs 约 50ms 切回。验收：niri msg focused-window 前后标题不变 + window.open 用例。
- 访问网页优先 ego（navigate → snapshot → click/fill）；web_search 找线索，curl/Playwright/CUA 备选。

## 后台窗口控制

操作 GUI 应用或改 scoped 输入前先加载技能 background-window-control。硬约束：能力只在 niri fork（/mnt/Video2/System/repos/niri，分支 scoped-input-poc）；重启 niri.service = 重启整个桌面（先问用户）；waybar 由 waybar.service 托管；回归夹具在 /mnt/Storage/projects-legacy/MyAI/.scratch/background-window-control/regression-visibility；红线：只清自己起的进程、禁 pkill -f、不读剪贴板、不把未定向键鼠发进当前会话。

## agent 桌面

按工作区共用一个嵌套 niri 桌面（key=工作区根 md5 前 8 位 ws-xxxxxxxx；向上找 .git/AGENTS.md/.dsh；$HOME 不是工作区）。钩子把每条 bash 的 WAYLAND_DISPLAY/DISPLAY/NIRI_SOCKET 指过去，GUI 默认在此、窗口停在 ue 工作区不抢焦点。

- 例外（优先级最高）：用户说「打开程序 / 我来验收 / 我自己看 / 自己点」→ 开在生产桌面并聚焦：env -u AGENT_DESKTOP WAYLAND_DISPLAY=$PROD_WAYLAND_DISPLAY DISPLAY=$PROD_DISPLAY NIRI_SOCKET=$PROD_NIRI_SOCKET setsid nohup <命令> &，再 prod-niri move-window-to-workspace → fullscreen-window → focus-window。
- 机制：dsh-web.service 经 launcher source prod-desktop-env.sh 固定生产桌面 → export BASH_ENV=agent-shell-env.sh → exec dsh web；旧 drop-in 已删。
- 回收：无窗口且 idle>15min 收；有窗口最长 2 小时；LRU 上限 16；死目录 24h 清。
- 管理：agent-desktop.py list | up [--key K] | down | env | run -- <命令> | prune；人桌面用 prod-niri/prod-xdo/prod-grim 或 PROD_*；niri msg 不带前缀 = 自己的桌面。
- GUI 工具（2026-12-17 起）：4 个预设都挂 dsh-scoped-input，工具 desktop_list / window_list / window_info / window_shot / window_pin / window_unpin / seat_input；默认 desktop=auto（当前 agent 桌面），desktop=prod 显式才碰生产；探针 ~/.local/lib/agent-seat-probe/bin。
- 接管输入只走 agent 座位：seat_input（先 scoped-target 钉窗，再 agent-seat-probe agent-0）；别用 wtype（可能绑到 seat0）；中文自动 wl-copy + ctrl+v。
- 物理 GPU 会话（VR/独占全屏/基准）回生产桌面：AGENT_DESKTOP=0 <命令>；其他 GPU 程序自己搬窗口。
- 兜底与禁忌：钩子起不来时 fail-closed（清空变量 + stderr 告警），绝不退回生产桌面；cwd=$HOME 时 AGENT_DESKTOP=0；不要 NIRI_SOCKET=$PROD_NIRI_SOCKET 塞进程；开错桌面的窗口不会自动搬。
- 看 ue 窗口只抓单窗（scoped-shot / window_shot），不整屏 grim；open-focused false 已压 activation 请求。

## 重启与会话库运维（2026-12-11）

- 重启不用问：改完配置/插件直接 ~/.dsh/bin/dsh-all-restart.sh [unit] 并验证；仍要先问的只有 niri.service 与 dsh-db-maintain.sh 真跑。
- 改完配置就自己重启并自测：重启完开空白模式会话实测，核对 ~/.dsh/sessions.db 的 request/header 与 system/message。重启会断当前会话，用 systemd-run --user --on-active=25s 延时触发，回复先发。
- 重启用 dsh-all-restart.sh（自己再入独立 systemd unit；日志 ~/.dsh/logs/dsh-all-restart.log）；不要 /tmp 脚本 + setsid。
- 会话库：dsh-db-maintain.sh --dry-run 先看统计，真跑会停实例 → 按 --keep-days（默认 30）删旧会话 → VACUUM → session-search.db 轮换重建 → 重新拉起。

Windows 服务与重建判据、会话监察（dsh-guard）、其他桌面观察（dsh-desktops/dsh-view）、磁盘回收、模型目录：见 ~/.dsh/README.md「运维备忘」各节。

## 表达与决策默认规则（2026-12-14）

- 说人话（speak-human）：默认程序员模式——结论先行、因果直说、禁官腔黑话、删防御废话；改代码/跑命令/排障/调研必须区分已验证、仅读源码推断、未实跑。task-exec 例外：最终答复不输出收尾段，只走 task_report / task_acceptance_submit。用户说「讲给外行听」→ 普通人模式（零术语 + 一次一件事 + 生活例子）；说「说人话 / 没听懂」→ speak-human 救火。架构/流程复杂或对比表超 4 行 3 列 → 优先 visual-explainer 单页 HTML。「大胆用 token」指的是分析与验证过程的投入，不改变面向用户答复的篇幅规则。
- 选项光谱（option-spectrum）：开放方案/选型/多路线取舍 → 拍 3–4 档（保守→常规→激进→极端），末尾明确推荐；极端档写全 6 项（收益天花板、最坏翻车、隐含前提、可逆性/回滚、二阶副作用、止损底线）；按需联动 thinking-first-principles / pre-mortem / reversibility / second-order；单一事实查询、明确单步指令、已拍板执行不触发。
