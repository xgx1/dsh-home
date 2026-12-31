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
| `profiles/web/` | 各 profile 的 composition：`cordis.toml` + `cordis.patch.toml` + `package.json` + `.npmrc` |
| `dsh-env.sh` / `dsh-web-launch.sh` | 启动脚本，被 `dsh-web.service` 调用 |
| `keys.example.yaml` | 凭据模板（**只有键名与格式说明，没有值**） |

不跟踪、且**永远不该**进仓库的：

| 路径 | 原因 |
|---|---|
| `.credentials.yaml` | 17 个 API key，多数明文。跨设备靠 `keys.example.yaml` 重建 |
| `.env` / `**/.env` | 本机环境层，本身就构成一份凭据 |
| `sessions/` `attachments/` `cache/` | 纯本机运行时数据（~190MB）。`sessions/` 目录名按项目路径编码，换设备即失效 |
| `storages/` `task-manager/` | 全是本机绝对路径的本机状态，跨设备会互相覆盖 |
| `skills/` | 根目录下的技能**全是软链**（数量随源仓变化，别当常数；2026-12-16 瘦身后约 360 条），由 `dsh-extensions/install-skill.sh` 从仓库外部生成。注意 `.gitignore` 里写的是 `/skills/`（锚定根目录）——`.agent-presets/*/skills/` 是 preset 自带的技能，属于要跟踪的内容，别把它一起吞掉 |
| `bin/hypr-place` `evolve/` | 本机专属（前者依赖 Hyprland；后者含 `rubric.key`）。`bin/` 已按 `bin/*` 整体忽略，只反选上面两个可移植脚本 |
| `profiles/*/node_modules/` | 依赖产物，靠 `bun install` 重建 |

判断标准只有一条：**这台设备独有的状态，不属于这个仓库。**

## 依赖：`~/.dsh` 恢复不了的东西

`profiles/web/package.json` 里 13 个依赖全是 `link:` 绝对路径，全部指向 `/mnt/Storage/projects-legacy/MyAI/dsh-extensions/`（含 `dsh-dracula-theme`；`node_modules/` 里另有 `dsh-onedark-theme` 是旧残留，不在依赖表内）：

```json
"@changfenhuang/dsh-genui": "link:/mnt/Storage/projects-legacy/MyAI/dsh-extensions/vendor/dsh-genui"
```

**这两个文件两台机器不能共用一份**：Linux 侧是 `/mnt/Storage/projects-legacy/MyAI`，Windows 侧是 `C:\Users\Admin\Project\MyAI`；拉到另一台后按本机实际路径改一次 `profiles/web/{package.json,.npmrc}`（2026-12-14 起配置层一律写实际路径，不再依赖 `~/projects` 软链）。

### 旧路径兼容软链（只给老会话看，不是配置依赖）

2026-12-14 项目集中到 `/mnt/Storage` 后，旧路径（`/mnt/Video/*`、`/mnt/Video2/*`、`~/projects/*`）一度被整批删掉，
结果 `sessions.db` 里 754 条老会话的 `header.cwd` 全部失效，resume 时报
`working-directory: directory does not exist: ...; the current working directory ... is also unavailable`。

处理办法是**把旧路径建成软链指回实际位置**（只加软链，不动仓库、不改配置）：

- 修完 754 → 10 条；`~/.dsh/bin/dsh-cwd-relink.py --scan` 可随时复查，`--apply` 按脚本里的 `MAP` 重建软链。
- 遗留不可修的：`/mnt/Video/Jianyi`（工作副本已随旧盘消失，只剩 `/mnt/Storage/gitserver/Jinyi.git`）、
  `/mnt/Video2/System/src/SystemTools`、`/mnt/Video2/ps`。
- `/mnt/Video/park` 是**迁移残留的空目录**（只剩 `Intermediate/Build/SourceFileCache.bin`），实际项目在
  `/mnt/Storage/projects/park`；有 26 条会话指着它，另有会话在里面跑 UE 构建，所以当时没动，等它空闲再换成软链。
- 软链有前提：`/mnt/Video`、`/mnt/Video2` 是 `nofail` 挂载（`/etc/fstab`），盘没挂上时软链就不存在。想彻底摆脱，
  得改 `sessions.db` 的 `header.cwd`（要停 dsh-web，会让所有在跑会话断线）。

因此恢复顺序必须是**先项目、后配置**。新设备需要：

1. `/mnt/Storage/projects-legacy/MyAI`（含 `dsh-extensions`，其下 `vendor/` 与 `skills/` 是 git submodule，共 17 个）
2. `/home/sx/projects/ps-tool`（真身；System 里 `subprojects/ps-tool` 只是指针软链。`install-skill.sh` 的技能源之一：`.dsh/skills/`；2026-11-17 起 `update-app` 已并进它）
3. DSH 本体检出 `/mnt/Storage/projects-legacy/MyAI/deepseek-harness` 与 `~/.local/bin/dsh`

## 新设备恢复

```bash
# 1. 先备好上面「依赖」一节的三个仓库，并初始化 submodule
cd /mnt/Storage/projects-legacy/MyAI/dsh-extensions && git submodule update --init --recursive

# 2. 取回本仓库（若 ~/.dsh 已存在，先保证它与远端一致）
cd ~/.dsh && git init -b main && git remote add origin https://github.com/xgx1/dsh-home.git
git fetch origin && git checkout -f main

# 3. 重建 profile 依赖（link: 指向刚备好的 dsh-extensions）
cd ~/.dsh/profiles/web && bun install
mkdir -p patches        # 空目录不进 git，但组成需要它存在

# 4. 重建技能软链（数量随源仓变化，当前 363 条；指向 dsh-extensions/skills/）
/mnt/Storage/projects-legacy/MyAI/dsh-extensions/install-skill.sh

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
| `dsh-web.service` | DSH 生产实例（10001），同时**拉起全部 MCP 子进程**与本机 auto-router 的 Rust core（dsh-key-pool 插件宿主，10003）；本机服务总入口 http://127.0.0.1:10000/ |
| `xerj.service` | XERJ 代码检索节点（127.0.0.1:9200，本机 `--insecure`；`--embed-mode lexical` 内置特征哈希，离线最快，不加载神经模型） |
| `xerj-myai-watch.service` | XERJ MyAI 工作区增量 watcher（`autoindex /mnt/Storage/projects/MyAI --prefix myai --no-graph --watch`） |
| `codebase-memory.service` | CBM 代码图谱 daemon + UI（127.0.0.1:10010），auto_index + watcher |
| dsh-key-pool 插件（宿主内 Rust core） | 本地模型路由（10003 / 10004）：dsh-web 与 lizi-dsh 里的 dsh-key-pool 插件宿主拉起 `rust/target/release/dsh-key-pool-core` 子进程（崩溃由插件退避重启，无独立 systemd unit）。池成员额度每 10 分钟轮询一次，每小时巡检登录态，失败时调 `bin/dsh-login.mjs` 自动重登 |
| `api-pool-watchdog.timer` → `.service` | 每小时巡检 10003 / 10004 两个 router（宿主 unit 状态、key 池、journal 错误与 /v1 E2E）；router 由插件监管不自动重启（重启宿主会断会话），代理端口仍可自动修，修不了发桌面通知 |
| `dsh-login-sensenova.service` | 无头 Helium（CDP 9224），保存 SenseNova 登录态 |
| `dsh-login-opendesign1.service` / `dsh-login-opendesign2.service` | 无头 Helium（CDP 9225 / 9226），分别保存两个 OpenDesign 账号的 Google 登录态 |

unit 里**没有任何密钥**——`dsh-web-launch.sh` 会 source `dsh-env.sh`，把 `.credentials.yaml`
的 `*_API_KEY` 注入启动环境。所以本仓库可以公开，而密钥仍只在各设备本地的凭据文件里。

### 额度显示与自动重登（Linux）

### 2026-12-27：auto-router 改为 dsh-key-pool 插件宿主里的 Rust core

- 旧 `bin/auto-router*.mjs` 与 `dsh-auto-router.service` / `lizi-auto-router.service` 已删除/停用；实现是 `dsh-extensions/plugins/dsh-key-pool/rust`（crate `dsh-key-pool-core`），由插件宿主（`lib/index.js`）随 dsh-web / lizi-dsh 拉起并监管（崩溃退避重启，宿主退出 SIGTERM）。
- 主实例走默认路径（`~/.dsh/bin/auto-router.json`、台账 `~/.dsh/auto-router-usage.json`、状态 `~/.dsh/api-pool/router-state.json` / `pins.json`、登录脚本 `~/.dsh/bin/dsh-login.mjs`）；lizi 实例按 `DSH_HOME=/home/sx/projects/lizi-ai/home` 落在 lizi home 下（配置 `home/bin/auto-router.json`、台账 `home/auto-router-usage.json`、状态 `home/api-pool/`）——lizi 面板因此也有 token 指标/曲线。
- 改配置生效：杀 core 子进程让插件重拉（`api-pool-retry.py` 已如此做），或重启宿主；不要为了重启 router 去 `systemctl restart dsh-web`。
- 看日志：`journalctl --user -u dsh-web.service | grep -E 'auto-router|key-pool-core'`（lizi 看 lizi-dsh.service）。自检：`dsh-extensions/plugins/dsh-key-pool/rust/target/release/dsh-key-pool-core --selftest`。
- Windows 用 `profiles/web/cordis.patch.windows.toml` 里的 `dsh-key-pool.configPath` 指向 `bin/auto-router.windows.json`；Rust core 二进制在 Windows 侧用 `bun run rust:build` 构建。

auto-router 的额度采集按成员配置：`browserPort` 指定读哪个登录浏览器的 CDP 端口，`login` 指定失效时怎么恢复。`chatgpt-codex`（池 `gptpro`，只读额度）读 `~/.dsh/.credentials.yaml` 的 `llm-pi-ai/openai-codex` OAuth 凭据调 `https://chatgpt.com/backend-api/wham/usage`，显示 ChatGPT Pro（Codex 订阅）的额度窗口、已用百分比与重置时间；凭据缺失/过期只显示原因（在 DSH 用一次 openai-codex 刷新）。
`usagePollMs` 默认 10 分钟一轮；单个成员抓取出现瞬时网络错误时 60 秒后重试。页面在 http://127.0.0.1:10003/ ，JSON 在 `/status`。

### 用量台账与调用指标（2026-12-21）

`/status` 的 `usageSummary` 除 token 汇总外带 `metrics`（`hour/today/month` 三段），字段：`inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheHitRate, cacheReportedInput, cacheReportedHitRate, cacheReportedResponses, cacheMissingResponses, cacheReportedRate, firstTurnRequests, firstTurnInputTokens, firstTurnCacheReadTokens, firstTurnCacheHitRate, continuationRequests, continuationInputTokens, continuationCacheReadTokens, continuationCacheHitRate, firstTurnShare, requests, failedRequests, accessFailureRate, keySwitches, keySwitchRate, modelSwitches, modelSwitchRate, upstreamAttempts, upstreamFailures, upstreamFailureRate`。计数与 token 同桶落在 `~/.dsh/auto-router-usage.json`（`stats` 字段；旧版只有 `hours` 的文件兼容读取，指标从 0 起算）；`--selftest` 不写生产台账。
口径：输入/输出取上游 usage 拆分（输入含缓存命中；Anthropic 形状把 cache_read/cache_creation 并入输入），缓存命中率 = 缓存命中 token / 输入 token；上报样本命中率（`cacheReportedHitRate`）= 缓存命中 token / `cacheReportedInput`（只累计上报了缓存字段那些响应的输入 token，没有缓存字段的响应不进分母）；换 key / 换模型转移率 = 单次请求内曾切换过的请求 / 总请求；访问失败率 = 最终返回 4xx/5xx 的请求 / 总请求；上游访问失败率 = 非 2xx、网络错或超时的上游尝试 / 上游尝试（消费者主动断开不计）。分母为 0 时对应比率为 `null`。首轮/续聊按请求消息数拆分（`messages` ≤ 1 算首轮）：`firstTurnRequests`/`continuationRequests` 是请求数，`firstTurnInputTokens`/`firstTurnCacheReadTokens`（以及 continuation 同名字段）只累计带该标记的响应 token，`firstTurnShare` = 首轮请求 / (首轮+续聊)。
- 2026-12-21 失败治理与逐成员/模型明细：`metrics.hour` / `metrics.prevHour` 新增 `byPool` / `byMember` / `byModel`，每项含 token 拆分、缓存上报/缺失计数、`requests`（有 usage 的响应数）、上游尝试/失败、网络错/超时/其他失败、换号次数、状态码分布（`byStatus`）及 `failureRate` / `cacheHitRate` / `cacheReportedRate`；逐池/成员/模型明细落盘保留 72 小时，旧台账兼容读取且明细从 0 起算。`/status` 的 `quarantine` 列出配置隔离的模型/成员。`bin/auto-router.json` 当前隔离 `nvidia/nemotron-3-ultra-550b-a55b:free`，以及 2026-12-21 实测额度耗尽的成员（OpenRouter free×3、Google 高配额×3、Cohere trial、OVH free×2、odgo×2、sns、sensenova、stepfun；配额重置后手动从 `quarantine.members` 删除并重载即可恢复）；DEGRADED function / missing thought_signature 类 400 走定向换号，其余 400 原样透传。网络错误不冷却 key：前 2 次先对同一成员退避 250/500ms 原地重试（保住会话 pin 与上游 prompt cache；2026-12-22 由 1 次加到 2 次），第 3 次起本轮临时排除该成员换用其他成员，成功后改钉新成员；总上限 4 次（`NET_INPLACE_RETRIES=2`、`NET_RETRIES=4`），没有其他可用成员时回退同成员退避重试。成员长冷却（>5 分钟：401 1h、额度 3h/3d）才清掉指向它的 pin，短暂冷却（≤5 分钟：超时 5s、限速 60s、5xx 5min）保留 pin（`pinSession` 也不抢占短暂冷却中的 pin，阈值 `pinKeepCoolMs`）；重启加载时丢弃已不存在/隔离成员及冷却中的 pin。
- 2026-12-22 缓存与失败率整改：`auto`、`auto-bg` 设 `priority: true`：按池顺序（auto：ocgo → odgo → sns；auto-bg：ocgo → free-high）前池还有可用成员就不摊到后池，`auto-low` 仍全池按并发上限摊平；`sticky` 本就默认开，`/status` 快照现在也列出 `priority` / `sticky`。422 带账户级额度文案（`key/account/daily/monthly/weekly/usage/credit/quota/plan/billing limit`、`quota exceeded/exhausted`、`insufficient quota/credits/balance`）按额度耗尽处理（换号 + 3h/3d 冷却），其余 422（内容安全等）仍原样透传。隔离 5 个实测死号成员（kilo / kilo-gateway 的 upstage_solar_mini_4_5_free——日额度耗尽；nvidia 的 minimax_m3_1_flash、kimi_k3_1_pro、stepfun_ai_step_5_preview——连续无响应）。指标新增 `cacheReportedInput` / `cacheReportedHitRate`（逐池/逐成员/逐模型明细同样带）：实测 gemini-3.1-flash-lite 31 次请求只有 19 次带缓存字段、gemini-3.5-flash-lite 8/8 都不带（直连复核 8 token 小请求的 usage 只有 `prompt/completion/total_tokens`），用全量输入当分母会把命中率算低。`--selftest` 新增 422 与上报样本命中率断言，并把分布/空闲测试改用无 priority 的合成定义。响应完成时 journal 追加一行 `usage <成员> in=… out=… cacheRead=… cacheWrite=…`（上游没报缓存字段时附 `nocachefield`）；ocgo-2 并发上限 20→8（24h 失败率 8.4%，ocgo-1 2.0%），ocgo 池上限 60→48。
- 2026-12-22 慢节点治理：流式请求（`stream:true`）首包（响应头）超时收紧到 2 分钟（`streamRequestTimeoutMs`，实测本机 SSE 1.5s 回响应头），挂死上游不再拖满 DSH 的 5 分钟流空闲超时。自身超时、undici 自带 headers/body/connect 超时、客户端久等才断开（`abortSlowMs` 2 分钟：DSH 5 分钟流空闲超时或用户取消）统一按慢节点处理：走 `noteTimeout` 冷却 6 分钟起倍增减式（`timeoutCooldownMs`），封顶 1 小时，成功一次清零；undici 超时不再按网络错原地重试。冷却 >5 分钟（`pinKeepCoolMs`）会清掉指向该成员的会话粘性，所以 DSH 10 秒后的重试会换到其他成员（此前超时只冷却 5 秒且保留粘性，08:36 stepfun 连续 4 次 5 分钟超时）。
- 2026-12-22 巡检 4 项整改：`auto` 池去掉 `free-high`（只留 ocgo → odgo → sns；auto-bg 仍保留 free-high 回退）；长周期额度文案纳入 `isQuotaExhausted`（OpenRouter `free-models-per-day`、Cohere `per month`、Google 免费层同时含 per minute/per day 的 429），并解析 Google `retryDelay` 决定冷却时长；auto-bg 加 `fixedSession: true` 让所有后台请求共用一把 key（不再把无缓存的冷调用摊到全部付费 key），模型并发上限 8→4；OpenViking 侧同步把 `vlm.max_concurrent` 3→2、`queue_workers.session_commit.max_concurrent` 4→2、`rules.compiler.max_concurrent` 2→1（`~/.openviking/ov.conf`，重启 openviking-server 生效）。
- 2026-12-22 首轮/续聊拆分 + 工具历史规避 + 网络重试 2 次：usage 指标新增首轮/续聊请求数与各自输入/缓存命中率。Gemini OpenAI 兼容层对带工具历史的请求会因缺 `thought_signature` 回 400（换号躲不开）：`auto-router.pools.json` 的 5 个 Google 成员都标 `rejectToolHistory: true`（`api-pool-cli.py` export 自动带上），请求历史含 tool/function/tool_use/tool_result 时 `pickAny`/`pickForAttempt` 跳过这些成员；`gemini-3.1-flash-lite`、`gemini-3.5-flash-lite` 另加入 `quarantine.members` 临时隔离（额度并未耗尽，纯工具历史问题，确认带工具历史会话稳定后可解除，不带工具历史的请求解除隔离即可恢复）。网络错原地重试 1→2 次（第 3 次才换号，总上限 4）；`--selftest` 新增首轮/续聊指标与工具历史跳过断言，并更新网络换号用例。
- 2026-12-22 排定解锁（`unlockAt`）：成员配置新增 `unlockAt`（ISO 8601 时间）。加载时把它解析成 `holdUntil` 作为初始冷却（`cooldownUntil`），到点前不参与选号、不提前探活（`shouldSkipProbe` 见到未到点的 `holdUntil` 直接跳过），到点自动可用、无需重启；到点后首次请求若仍耗尽会按正常 3h/3d 冷却。`/status` 成员快照暴露 `unlockAt`。`bin/auto-router.json` 已把 `odgo-2`、`sns-1` 从 `quarantine.members` 移出并配 `unlockAt: 2026-12-23T08:00:00+08:00`（到点前按冷却 ~21h 处理；`sensenova--sensenova_6_9_flash` 同账号的免费池模型仍留在隔离）。`--selftest` 新增 `unlockAt` 解析/选号/探活断言。
- 2026-12-22 恢复全池摊平：`auto`/`auto-bg` 去掉 `priority: true`（回到按并发上限/空闲摊平），`auto-bg` 去掉 `fixedSession`；`auto` 池恢复 `free-high`，`auto-bg` 恢复全部五池（free-low、free-high、ocgo、odgo、sns）。删除 `odgo-2`/`sns-1` 的 `unlockAt`；清理 `quarantine.members` 中复测已恢复的 sensenova、openrouter nano/super_vl、kilo/kilo-gateway upstage 以及两个不存在的 id（gemini-3.1/3.5-flash-lite），openrouter ultra 成员条目删除（模型级隔离仍保留）；`odgo-2` 复测 402 first_recharge_required 改为隔离，新增隔离 `nvidia--z_ai_glm_5_3_flash`（24h 21 次 UND_ERR_HEADERS_TIMEOUT、0 次成功；auto-bg 首次转发挂 5 分钟超时）。`--selftest` 新增无 priority 时摊平覆盖全部可用成员、自动模型配置回归（auto 含 free-high、auto-bg 含五池、不设 priority/fixedSession）与 `unlockAt` 合成用例。验证：`--selftest` 0 FAIL/EXIT=0（`~/.dsh/tmp/router-selftest.log`）；隔离清理后重启，9 路 `auto`、两批各 3 路 `auto-bg` 真实转发全部 200，在用 19 个成员均有成功请求（`~/.dsh/tmp/router-since-restart.log`）；再加入 z-ai 隔离重启后 30 秒内真实流量重新命中 ocgo、odgo、free-high、free-low（`~/.dsh/tmp/router-since-quarantine.log`）。
- 2026-12-22 omni 多模态池：按用户要求新增独立 `omni` 池（`maxConcurrent` 2）专供多模态（图片/音频/视频）任务，两个 Gemini 直连成员 `google-ai-studio--gemini_3_8_flash`（`gemini-3.8-flash`）与 `google-ai-studio--gemini_3_1_flash_lite`（`gemini-3.1-flash-lite`，AA 34），共用 `GEMINI_API_KEY`（`generativelanguage.googleapis.com/v1beta/openai`，1M ctx）；模型 `omni` 只指向该池（`forceReasoningEffort: high`，`sticky: true`）。两成员带 `unlockAt: 2026-12-22T16:05:00+08:00`（免费档日配额 08:00Z 重置；之前实测 `limit: 0` 的 `gemini-omni-*` 不接、`gemini-3.1-flash-lite` 500 次/日已耗尽、`gemini-3.8-flash` 503/429）。DSH 侧 `profiles/web/cordis.patch.toml` 加 `auto-router` 的 `omni` 模型（`input = ["text","image"]`——pi-ai 的 modality 词汇表只有这两项；音频/视频得脚本直打 `http://127.0.0.1:10003/v1/chat/completions`，`model=omni` + `input_audio`/视频帧）并加入 `allowedModels`，子 agent 才选得到。验收脚本 `bin/omni-verify.py`（真实音频转写 + 图片描述，结果写 `~/.dsh/tmp/omni-e2e.json`），已挂 16:06 一次 `systemd-run --user --on-active=4100s --unit=omni-e2e-check` 定时验证。
 - 2026-12-22 冷却状态持久化与重试/重置修正：成员冷却截止与 3h/3d 升档计数（`cooldownUntil`/`quotaStrikes`/`failStrikes`/`timeoutStrikes`/`errorTotal`/`lastError`）防抖 500ms 落盘 `~/.dsh/api-pool/router-state.json`（0600，SIGTERM/SIGINT 退出前刷盘；启动在 `loadPins()` 之前恢复，冷却中的成员不会把 pin 带回来；`unlockAt` 的 `holdUntil` 不会被落盘的更短冷却覆盖）。`POST /api/reset` 不再把 `inflight` 清零（只由在飞请求自己 `release()` 归还，清零会把并发计数变负），保留未到点的 `holdUntil`，清空失败档位/`netFails`/`lastError`/`lastErrorAt` 并立即落盘，新增 `?member=` / `?pool=` 局部重置（未命中 404，响应 `{message, reset, held}`）。`api-pool-reset.timer` 每日 08:30 不再盲调 `/api/reset`，改为 `POST /api/probe?includeCooling=1`：仅放行 `quotaStrikes>0` 且不在 `unlockAt` hold 的冷却成员各探一次（失败不再升档，成功清零档位），新增 `POST /api/probe` 返回 `{ok, includeCooling, probed, cooling}`。整轮转发失败（`forwardInner` 返回 error，未知模型除外）后等待 5s 重试，最多 5 次（`retryDelayMs`/`retryMax`），仍失败返回最后一次错误；客户端 abort 打断等待并保持 AbortError。`--selftest` 新增状态快照/文件往返/hold 保护/reset 语义/每日复检/整轮重试与取消打断断言，网络错上限用例改测单轮 `forwardInner`（避免外层重试放大调用次数）；0 FAIL/EXIT=0（`~/.dsh/tmp/auto-router-selftest.log`）。
- DSH 内置计划任务「每小时巡检 API 池缓存与失败率」每小时只读检查上述逐成员/逐模型/逐池指标、`quarantine`、成员状态与 journal，给出缓存命中率和失败率诊断及改进建议，不改生产配置、不重启服务；需要改配置的由用户决定。
- 2026-12-24 Ark 并发闸门按用户确认放开：用户说明 Ark 侧没有并发限制，`bin/auto-router.json` 的 `pools.ark.maxConcurrent` 与 `ark-1.maxConcurrent` 均从 8 调到 100。`node bin/auto-router.mjs --selftest` EXIT=0；重启 `dsh-auto-router.service` 后 `/status` 显示 ark/ark-1 `maxConcurrent=100`，12 路并发 smoke test 全部 200，期间 `/status` 观测到 ark `inflight` 峰值 17（超过旧上限 8），未触发 timeout/冷却。
- 2026-12-24 超时冷却阶梯与限额准确重置：按用户口径，慢上游超时（自身超时、undici headers/body/connect 超时、流卡死、客户端久等才中止）统一改为冷却 30 秒起倍增减式、封顶 5 分钟，连续第 10 次（含）起改冷却 24 小时，成功 2xx 一次清零 `timeoutStrikes`；`bin/auto-router.json` 新增 `timeoutCooldownMs` 30000、`timeoutCooldownMaxMs` 300000、`timeoutHardStrikes` 10、`timeoutHardCooldownMs` 86400000（Windows 配置未写这几项时走代码同款默认值）。超时路径现在即使冷却 ≤5 分钟也强制清掉指向该成员的会话 pin（`prunePinsForMember(member, now, true)`，取代 2026-12-22「超时冷却 >5 分钟才清 pin」的规则），保证下一次重试直接换号，其它短暂冷却仍保留 pin。额度耗尽冷却优先用上游给出的准确重置时间：已采集的成员额度窗口里匹配报错周期（weekly/monthly/daily/rolling）的 `resetsAt` 优先，其次响应体 `reset_at`/`resets_at`（ISO 或秒/毫秒数字）、Google `retryDelay`、`resets in 3d 23h` / `resets in 3h` 这类相对文案，以及 `Retry-After`（额度场景不再被 10 分钟截断）；拿不到任何重置提示才回退 3h/3d 两级。`--selftest` 新增 30s→60s→120s→240s→5m→（第 10 次）24h 阶梯、OpenCode 3d23h / OpenRouter 3h / Google retryDelay / reset_at 数字与别名 / 额度窗口 resetsAt 优先 / Retry-After 不截断 / 超时 force 清 pin 断言。
- 2026-12-24 SNS 备用模型调整：按用户要求把 `sns-2` 从 `sensenova-6.9-flash` 改为 `sensenova-6.8-flash-lite`（`bin/auto-router.json` 与 `--selftest` 断言同步更新，contextWindow 262144）；直连实测 HTTP 200，消耗走 Flash-Lite积分池。
- 2026-12-24 移除 auto-low 与 Low fallback：`bin/auto-router.json` 删除模型 `auto-low` 及池 `free-low`、`low-fallback`、`low-fallback-tools`，`auto-bg` 的池列表去掉 `free-low`；`api-pool-cli.py` 去掉 low 分层（AA<30 或上下文<500K 的模型不再入池，`export` 只生成 `free-high`），`api-pool-watchdog.py` E2E 模型偏好、`profiles/web`/`profiles/headless` 的模型清单与默认模型、`dsh-selfheal.sh` 注释里的 auto-low 引用一并清理；顺手清掉 quarantine 里已不在任何池的旧成员条目与模型级 nemotron 条目。同时按用户要求 SNS 池并发 1→2 并新增成员 `sns-2`（模型 `sensenova-6.9-flash`，与 `sns-1` 的 `deepseek-flash` 共用 `SENSENOVA_API_KEY`，各并发 1，`browserPort` 9224 复用 SenseNova 登录态读额度）。
- 2026-12-24 请求图片预算守卫（家宽上行 ~1Mbps）：DSH 默认 `maxRequestImageBytes` 20MiB 等于每次传 3 分钟，OpenViking 客户端又直接塞原图；新增 `bin/auto-router-image.mjs`，转发前扫描 OpenAI `image_url` / Anthropic `image` 槽位，base64 总量超过 `imageShrink.maxTotalBase64Bytes`（`bin/auto-router.json` 配 1572864 ≈ 1.5MiB、约 12 秒上传）时用 sharp 逐图确定性重编码（JPEG/无 alpha WebP、最长边 2048/总像素 2048²、质量阶梯 85→75→60 后继续缩边，直到单图分得 3 份均分之一预算；同图同参数哈希缓存保持 prompt cache 稳定）。`imageShrink` 可配 `enabled/maxTotalBase64Bytes/maxDimension/maxPixels/maxInputPixels/qualities/cacheEntries`，sharp 缺失或 `enabled=false` 时不压缩；每次转发日志 `req` 增加 `bytes/imgs/imgB64`，触发时追加 `image-shrink model=… b64=A->B reencoded/cached/skipped/ms`。DSH 侧 `profiles/web/cordis.patch.toml` 的 `auto-router` route 同步收紧：`maxRequestImageBytes=1572864`、`requestImageBudgetCount=3`、`requestImageMaxDimension=2048`、`requestImagePixelBudget=4194304`（每张最多 393KB raw / 0.5MiB base64，3 张正好填满，超出由 image-offload 淘汰最旧图），重启 dsh-web 生效。验证：`node bin/auto-router.mjs --selftest` 0 FAIL（含 image-shrink 断言）；重启路由后实测 7,695,308 base64 PNG 请求 80ms 压到 1,466,668（日志 `image-shrink`），300KB 小图原样通过且 `imgB64=300204`；`dsh web --dump-config` 确认四项预算已进入 provider 配置。

- 2026-12-25 SNS 主备模型调整：按用户要求把 `sns-1` 从 `deepseek-flash` 改为 `sensenova-6.9-flash`（`bin/auto-router.json` 的 model 与 aaScore 59.0，contextWindow 保持 1048576；`sns-2` 仍为 `sensenova-6.8-flash-lite`）；`node bin/auto-router.mjs --selftest` 断言同步更新，EXIT=0 / 0 FAIL。直连实测 `sensenova-6.9-flash` HTTP 200（2.08s）；重启 `dsh-auto-router.service` 后 `/status` 显示 sns-1 model=`sensenova-6.9-flash`，真实 `auto-bg` 请求命中 sns-1 并成功返回 usage（in=60979 out=8192），未再报 429。

- SenseNova：`login.kind=sensenova-password`，用户名从配置或 KeePass 读，密码由 `KEEPASS_MASTER_PASSWORD` 解锁 `~/.local/share/dsh-secrets.kdbx` 后读取，不落日志。登录页默认停在「手机号登录 / 注册」标签，脚本会先点「账号密码登录」切到用户名+密码表单（等密码框真的出现，点击被丢掉会重试）；页面 14 秒内没载入就重开一次。开登录页前先清掉 localStorage 里过期的 `access_token`——带着过期 token 访问 `/login` 会被 SPA 直接送去 `/docs`，看不到登录表单（2026-12-30 修复：开机首次自动重登因此失败）。
- OpenDesign：`login.kind=opendesign-google`，必须给 `email`；在独立 profile 里复用 Google 登录态，在账号选择页点对应邮箱。Google 登录态过期时若配置了 `cookieSourcePort: 9222`，会先尝试从日常 Helium 复制 Google Cookie 再登录。
- 手动恢复：`node ~/.dsh/bin/dsh-login.mjs --member <成员id>`。新增 OpenDesign 账号只需多开一个 `dsh-login-opendesignN` 浏览器 profile、在 `auto-router.json` 里填 `browserPort` 和 `email`。

### 登录态巡检与桌面入口（2026-12-16 新增）

- auto-router 默认每小时巡检带 `login.kind` 的成员（当前 `sns-1`、`odgo-1`、`odgo-2`），登录失效或离线时自动重登；自动重登失败后 1 小时内不自动重试，手动重登不受此限制。
- 本机接口：`GET /api/accounts` 返回账号状态与下次巡检时间；`POST /api/login/check`（JSON）触发巡检；`POST /api/accounts/<id>/relogin`（JSON）强制单账号重登。三个接口都只监听 `127.0.0.1:10003`，不新增 token 或公网入口。
- 自动重登失败会调用 `pstool-desktop --notice` 弹一次桌面通知；同一故障周期只通知一次，账号恢复在线后再次失败才重新通知。
- `pstool-desktop` 左侧「系统与监控 → 账号自登录」（Ctrl+0）每 2 秒刷新 `GET /api/accounts`；切走页面暂停、切回立即刷新；服务不可达时显示错误条并禁用检查/重登按钮，恢复后自动恢复。

### API key 池每小时巡检（2026-12-19 新增）

- `bin/api-pool-watchdog.py`（systemd `api-pool-watchdog.timer`，每小时 + 开机 5 分钟）：
  `check` 巡检 10003（dsh）/ 10004（lizi）两个 auto-router —— 宿主 unit 状态与 `/status`（router 不自动重启）、每模型与每池可用
  key 数（冷却/无凭据/余额不足/登录失败）、上次巡检以来的 journal（未捕获异常、ECONNREFUSED、全忙/耗尽）、
  有容量时一次 16-token `/v1` E2E。
- 能自动修：router 挂了先在预算内 `systemctl --user restart`（失败会记录并在下次不再空转）；Clash 代理端口
  拒绝连接（7890/7898）按已记录的方式拉起；修不了或属于账号层的（402 余额不足、403 登录失效、429 全忙）
  记 finding 并发 `notify-send`，同一问题 critical 6h / high 12h 冷却，恢复时发一次「已恢复」。
- 状态与记录（不入库，`.gitignore` 的 `api-pool/`）：`~/.dsh/api-pool/watchdog/{state.json,history.jsonl,findings.jsonl,latest.md}`；
  `latest.md` 是最近一轮快照，`history.jsonl` 每轮一行（含修过的动作与 E2E 结果）。
- 手动：`python3 ~/.dsh/bin/api-pool-watchdog.py check`（可加 `--no-notify --no-restart --no-e2e` 只读出快照）；
  `status` 看最近一轮；`report -m 1440` 看天级统计。存证据/回归测试脚本在 `bin/api-pool-test.py`（`--header` 可加自定义头）。

## MCP 前置依赖（配置同步 ≠ 那台设备能用）

`profiles/web/cordis.patch.yml` 里的 MCP 条目（cbm / ue / playwright）**随本仓库同步**，
但每条 `stdio` 型 MCP 都要**在设备上有那个命令**，否则 DSH 会静默跳过它（配置里带着
`failOnStartupError: false`），表现为"工具凭空消失"而没有任何报错。新设备需要另行安装：

| MCP | 命令 | 安装方式 | 本机版本 |
|---|---|---|---|
| cbm | `codebase-memory-mcp` | `uv tool install codebase-memory-mcp` | v0.12.1 |
| xerj | `xerj` | 官方发布二进制放入 `~/.local/bin/xerj`（配 `xerj.service`，说明见下节） | v1.0.0-rc.107 |
| playwright | `playwright-mcp` | `npm i -g @playwright/mcp`（软链到 `~/.local/bin`） | 0.0.80 |

装完用 `command -v <命令>` 逐个确认，再重启 `dsh-web.service`（MCP 子进程由它拉起）。
`http` 型（如 `mcp-ue` 的 `127.0.0.1:8000`）不依赖命令，依赖那台设备的服务在跑。


## 代码索引（XERJ + CBM，2026-12-24）

- XERJ 节点 `127.0.0.1:9200`（`xerj.service`，数据 `~/.local/share/xerj-data`），`code-search` 组 MCP 用 `xerj mcp --tools all --url http://127.0.0.1:9200 --no-autostart`；embedding 固定 `--embed-mode lexical`（内置特征哈希，离线、最快；154 个 autoindex 数据集下 CPU 神经 MiniLM 逐数据集回填过慢，不用模型）。
- 索引：`xerj autoindex /mnt/Storage/projects/MyAI --prefix myai --no-graph --max-minutes 0 --yes`；增量由 `xerj-myai-watch.service` 跑同一命令加 `--watch`（`--watch` 必须配 `--no-graph`，不写 relationship edges）。重建：`xerj autoindex remove --prefix myai --yes` 后再索引；`xerj autoindex status` 可看 resume/进度。
- CBM daemon `10010`（`codebase-memory.service`，auto_index + watcher）；当前覆盖工作区 27 个主 git 仓库（另有基线 `home-sx-projects-hoja`）。更新二进制后必须 `systemctl --user restart codebase-memory.service`。
- `context-groups.toml` 的 `code-search` 组两个 MCP 都是 `toolLoading = "eager"`：`load_group(["code-search"])` 一次加载后 XERJ/CBM 工具直接可用。使用规则见 `AGENTS.md` 与工作区 AGENTS.md。

## OpenViking 记忆后端（本机，`127.0.0.1:10006`，单实例共用）

`~/.openviking/` 不在本仓库（配置与数据都在设备本地）。要点：

- **unit**：`openviking-server.service`、`openviking-auto.{service,timer}`（每 30 分钟自动挂载只读 MCP + 补提交闲置会话）、
  `openviking-compile-merge.timer`（每周偏好归并）。权威副本都在 `deploy/systemd-user/`。
- **模型**：`ov.conf` 的 `vlm` 与 `rules.compiler` 走 ark Agent Plan —— `https://ark.cn-beijing.volces.com/api/plan/v3`、
  `deepseek-v4.1-flash-economy`、`${ARK_API_KEY}`（在 `~/.openviking/env`，600）。2026-11-30 从 open-design-go 切来：
  后者 coding plan 余额耗尽（402 `insufficient_balance`，`reset_at` 2026-12-05），会让记忆抽取与归档摘要全线失败。
- **重排**：`ov.conf` 的 `rerank` 走 OpenCode Go 的 System One decision 模型 `jev-1.16`
  （`provider: jev`、`api_base: https://opencode.ai/inference/go/systemone/v1/systemone`、`${OPENCODE_API_KEY}`、`mode: noul`、`threshold: 0.1`）。
  2026-12-30 停用并删除本地 `llama-rerank.service`（Qwen3-Reranker-4B GGUF @ :10008）与全部本地模型权重。
- **向量**：`ov.conf` 的 `embedding.dense` 走 OpenCode Go `https://opencode.ai/inference/go/openai/v1` 的
  `qwen3-embedding-8b`（4096 维，`${OPENCODE_API_KEY}` 在 `~/.openviking/env`，2026-12-30 从内置 GGUF bge-small-zh-v1.5-f16 512 维切换，全库重建）。
  换维度必须全量重建：停服 → 把 `data/vectordb/context` 挪开备份 → 起服（按新维度建集合）→
  `ov reindex viking:// --mode vectors_only --force --wait false` → 轮询 `ov status` 的 Embedding 队列到 0 → `ov find` 抽验。
  lizi 实例（10013，`/home/sx/projects/lizi-ai/openviking/ov.conf`）同配置；对它跑 CLI 要 `OPENVIKING_CLI_CONFIG_FILE=<指向 10013 的 ovcli.conf>`（`OPENVIKING_URL` 不生效）。
  OpenCode Go 的 OpenAI 兼容目录没有 rerank 类型（`/rerank` 404），但有 System One 的 `jev-*`（`type: decision`）可作重排，实测 24 篇文档约 4 秒。
- **tool env**：重装走 `deploy/install-openviking.sh`（`--check` 只校验 SDK 是否支持 `edit_source`）。
  必须带 `[bot,local-embed]` extras：缺 bot 服务起不来（2026-12-30 起 embedding 走 OpenCode Go，local-embed 已非向量检索必需）。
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

## 多机：单线 `main`（2026-12-13 起）

**`windows` 分支已退役**：两台机器都跟 `main`，不再有平台分支。历史上的「Linux 推进 main、Windows 常驻 windows」
是为了安放当时的平台差异（YAML/TOML 配置、独立 profile 集）；现在平台文件本来就都在 `main` 上——`deploy/windows/`、
`dsh-web-launch.ps1`、`bin/restart-dsh-web.ps1` 两边内容一致，`profiles/web/package.json` 的 `link:`
也都是同样的相对路径，分支只剩维护成本（退役前它已落后 main 45 个提交）。

```powershell
cd "$env:USERPROFILE.dsh"
git checkout main
git pull
```

规则：**改完就提交并推送 `main`，不要另建分支**。真需要「换平台就该不一样」的东西（PowerShell 启动器、按平台的
unit/计划任务），用文件名或注释区分后一起进 `main`，靠调用处选择，不靠分支。
### Windows 侧恢复顺序

1. `git clone` 到 `%USERPROFILE%\.dsh`，`git checkout main`。
2. 放 `.credentials.yaml`（不在仓库里；格式见 `keys.example.yaml`）。
3. `dsh plugin --profile web install`（`profiles/web` 的 `link:` 依赖需要 `dsh-extensions` 先 checkout）。
4. 计划任务用仓库里的定义装：`pwsh -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\deploy\windows\install-dsh-web-task.ps1`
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

- **`@deepseek-ai/dsh-cua-bundle` 已重新启用（2026-12-15）**，在 `profiles/web/package.json` 的 `dsh.profile.bundles` 末位。
  它自带 `cua-provider-registry`（`@deepseek-ai/dsh-computer-use`）与 `cua-windows`，所以 `profiles/web/cordis.patch.toml`
  里手插的 `computer-use` 和预设 `preset-all` 的 `cua` 行都加了 `disabled = "js:process.platform === 'win32'"`——
  不带平台条件启动就是 `service "computerUse" has been registered` / `provider "cua-driver-native" is already registered`
  加结尾 `dsh: warning: 2 entries did not activate`。11-24 那条「关掉预设 `cua` 行会让预设判 invalid」不成立：
  `preset/agent-preset-registry/src/definition.ts` 的 `plugins[].disabled` 就是合法字段。Linux 上 bundle 因
  platforms 只有 darwin|win32 被跳过（启动打印一条 skipping 警告），原 CUA 路径不变。
- **cua-windows 的 native helper 不能直接指向混了 net10 产物的 publish 目录（2026-12-15）**：上游换了目标框架
  （net10 → net48）后 `native/bin/win-x64` 里还留着旧的 `coreclr.dll`/`System.*.dll`，helper 一启动就
  `System.IO.FileLoadException`（事件查看器 Application/.NET Runtime），宿主侧只报
  `NATIVE_IO: Writing a helper request failed`。`dotnet publish` 不清输出目录：删掉整个
  `packages/experimental/cua-windows/native/bin/win-x64` 再按 `native-build.ts` 的命令 publish
  （`entry/CuaWindows.csproj -c Release -r win-x64 --self-contained true -p:EnableWindowsTargeting=true`）即可。
  本地已按要求改回 .NET 11 构建（见下条）。
- **cua-windows helper 本地改用 .NET 11（2026-12-15，用户要求「只用最新的 dotnet11」）**：上游 PR #9525 为缩体积把
  `native/entry/CuaWindows.csproj` / `native/protocol/CuaProtocol.csproj` 换成 net48；这里把它们改回
  `net11.0-windows10.0.19041`（本机只有 SDK 11.0.101），去掉 `Microsoft.NETFramework.ReferenceAssemblies`、`Polyfill`、
  `Microsoft.Windows.SDK.Contracts`（它的 TargetPlatformMinVersion 10.0.26100 与 19041 冲突；WinRT 投影在 net11 自带），
  并把 4 处 net48 专用 API 还原成 net11 写法：删掉 `entry/FrameworkIpc.cs`，`NativeServer` 用
  `PipeOptions.CurrentUserOnly`、`SharedRuntime` 用 `NamedWaitHandleOptions` 互斥体、`WindowCapture` 用回
  `WinRT.MarshalString`/`MarshalInspectable`/`MarshalInterface`。这些都是 `deepseek-harness` 生产检出里的**未提交本地改动**
  （csproj、3 个 .cs、删 1 个文件、2 个 `packages.lock.json`，另加未跟踪的 `native/NuGet.Config`），上游一更新就会被覆盖，要重做。
  产物 `native/bin/win-x64` 是 self-contained：511 个文件约 205 MB（net48 版才 4.5 MB）。`tests/`、`desktop-tests/` 还是 net10 TFM，没动。
  本机 `dotnet restore` 对 nuget.org 极慢（几十 KB/s，常挂住），`native/NuGet.Config` 把包源整个指到华为镜像
  `https://mirrors.huaweicloud.com/repository/nuget/v3/index.json`（8 秒下完 44 MB 的 runtime pack），宿主重启自带的
  `dotnet publish` 才秒过；删掉这个文件就回到慢源。验证：`dsh-cua-windows.runtimeconfig.json` 为 `tfm: net11.0` / 11.0.1，
  进程加载 `coreclr 11.0.126`，重启后 `cua.getCapabilities()`/cua.listApps 正常。
- **cua-windows helper 的 AOT / 性能调优（2026-12-15，用户要求「占用换时间」）**：`native/entry/CuaWindows.csproj` 加
  `PublishReadyToRun=true` + `PublishReadyToRunComposite=true`，crossgen2 把应用 + 框架预编译成一个 145 MB 的
  `dsh-cua-windows.r2r.dll` composite R2R 镜像；runtimeconfig 里加 `System.GC.RetainVM=true`、`System.Runtime.TieredPGO=true`。
  产物 512 个文件约 272 MB（纯 net11 是 205 MB）；首次 publish 约 65–90 秒（要从镜像下 `Microsoft.NETCore.App.Crossgen2.win-x64` 11.0.1）。
  实测（`dsh-cua-windows.exe --help` 启动耗时，交替采样中位数）：net11 未优化 59.1 ms → R2R 50.8 ms（约 −14%）。
  NativeAOT 没做：工程开了 `UseWPF`/`UseWindowsForms`（`System.Windows.Automation`、`System.Drawing`、WindowsAPICodePack），
  NativeAOT 不支持；协议层还用 `System.Text.Json` 反射序列化和 JsonSchema.Net，不在最小改动范围。
  Server GC 试过又撤了：`DOTNET_gcServer=1` 下启动中位数 54.9 → 64.2 ms，只测到启动变慢。
  ⚠️ 本机系统代理 `ProxyEnable=1` 指向 `127.0.0.1:7897` 但那个端口没有监听，走系统代理的 .NET NuGet 还原会 `NU1301` 失败
  （`curl.exe` 不走系统代理所以正常）。本轮 publish 时临时把注册表 `ProxyEnable` 置 0、结束后已还原为 1；代理程序没起来前，
  任何要联网还原的 dotnet restore/publish 都得先处理它。
- **home 级 user patch 层只认 `cordis.patch.toml`**：启动路径是
  `resolveProfilePatchPath($DSH_HOME)`（TOML 优先），而 `dsh --dump-config` 走的是
  `homePatchPath()`（写死 `cordis.patch.yml`）。所以 `arkcli helper` 之类写出来的
  `~/.dsh/cordis.patch.yml` 在**真实启动时不生效**（只在 dump-config 里看得见），
  要改 home 层就改 `cordis.patch.toml`。


## 运维备忘（从 AGENTS.md 挪入，2026-12-19）

### opencode 美国出口（2026-12-22 起：主实例里的 `🇺🇸 OpenCode出口` 组，7898 已停用）

- 现在只有**一个** clash-rs 实例（`clash-rs.service`，7897）。`DOMAIN-SUFFIX,opencode.ai` 与 `DOMAIN-SUFFIX,hcaptcha.com` 的规则在 `scripts/clash-rs/layers/rules.yaml` 里直接指向主实例的 `🇺🇸 OpenCode出口` 组（`scripts/clash-rs/layers/groups.yaml`）：url-test，8 个美西节点（4 中转 + 4 专线），探活 gstatic/204、`interval: 300`、`tolerance: 100`、`lazy: true`。出口仍是 AS401443（美国 LA），与旧链路一致。
- 旧链路（已停用）是「7897 → socks5 127.0.0.1:7898 → 第二内核 → 节点 IP 又被主实例 TUN 代理一次 → 日本节点 → 美国节点」三跳：opencode.ai 实测 1–4 秒，且 7898 的分组把 4 个更快的专线节点漏在组外。`oc-useu-proxy.service` 已 disable+stop，`~/.config/oc-useu/` 配置与单元文件保留作回滚；生成器 `~/.dsh/bin/oc-useu-regen.py` 已删除（它依赖已卸载的 Verge 运行配置）。
- 想回退到旧链路：`systemctl --user enable --now oc-useu-proxy.service`，再把 rules 层那两条规则改回 `OC-USEU` 并把 socks5 定义补回 `layers/proxies.yaml`，然后 `sudo clash-rs-refresh`。

### Windows：自动路由与重建判据

- Windows 计划任务：只需 `dsh-web`（3080）；`dsh-auto-router` 已废弃（2026-12-27 起 router 由 dsh-key-pool 插件在 dsh-web 内拉起 `rust\target\release\dsh-key-pool-core.exe`，配置由 `cordis.patch.windows.toml` 指向 `bin/auto-router.windows.json`）。清旧任务并体检 10003：`pwsh -File deploy\windows\install-dsh-auto-router-task.ps1`（现为卸载/体检脚本）；插件侧先 `bun run rust:build`；体检 `curl http://127.0.0.1:10003/status`；日志看 dsh-web 日志里的 `[auto-router]` 行（不再写 `~/.dsh/logs/auto-router.log`）。脚本一律 `pwsh.exe`（PowerShell 7），不用 `powershell.exe`（5.1 卸载不掉，只保证没有东西去调它）。
- Windows 重建 harness 后必须重启 dsh-web，判据是「宿主代次 == 磁盘产物」：用 `~/.dsh/bin/build-and-restart-web.ps1`（`-SkipBuild` / `-NoRestart` / `-VerifyOnly`）；不要只 `bun run build`；「3080 有响应 / 页面能开」不是判据。完整取证见 `~/.dsh/HANDOVER-2026-12-13-web-build-release-drift.md`。

### 会话监察（dsh-guard）

本机同时跑多个会话（GUI 里开着的、后台 teammate）。`~/.dsh/bin/dsh-guard.py` 每分钟由 `dsh-guard.timer` 扫 `~/.dsh/sessions/*` 的新 tool call 与主机状态，命中就追加 `~/.dsh/guard/findings.jsonl` 并给桌面发 critical 通知；**只读**：不写会话、不杀进程、不改别人的东西。

- 规则表就是脚本里的 `RULES` 与 `prod_repo_actions()`（改规则改那里，别在别处拷贝）：生产检出里的 git 写与构建/测试（编辑文件与 `bun install` 放行）、重启/停 `dsh-web`/`niri`/`waybar`、`pkill -f`、`kill -9 -1`、`pacman` 动 niri、`hyprctl`、往 `~/.dsh/skills` 写实体文件、碰 `.credentials.yaml`；主机侧盯 `dsh-web`/`niri` 的 MainPID、waybar 实例数、niri socket 数、niri 包与 `/usr/bin/niri` 是否回来。
- 读法：`dsh-guard.py status | report -m <分钟> | since -m <分钟>`，或 `journalctl --user -u dsh-guard -f`。命中 ≠ 违规，按 severity 人判；用户批准的动作也会被记录（带 session id），别当成别人的错。

### 其他桌面观察（dsh-desktops + dsh-view）

`~/.dsh/bin/dsh-desktops.py` 发现并盯着「别的桌面」，`dsh-view.py` 在 http://127.0.0.1:10005/ 展示（看进度、可直接接手）；由 `deploy/install-systemd-units.sh` 装成 `dsh-view.service` 与 `dsh-observe.timer`（每分钟）。

- 三类：① agent 桌面（`~/.dsh/agent-desktops/<key>/`，label 取 `desk.json` 的 workspace）；② 别的嵌套环境（靠 pid 自己的 socket 认）；③ 裸 `Xvfb :N`（本机已无 Xvfb，容器里的不算）。
- 每个桌面从自己 IPC socket 名认 wayland（`niri.wayland-3.<pid>.sock` → `wayland-3`）；不能取进程环境里的 `WAYLAND_DISPLAY`（嵌套 niri 的那项指向生产合成器）。
- 采集：整屏 grim 到 `~/.dsh/watch/desktops/<key>/shots/`，每窗用 fork 的 scoped-shot 单独抓；索引 `watch/desktops.json`，截图超 1 GiB 自动裁。
- 接手：`dsh-desktops.py action <桌面> focus-window|type|key|click ...`；agent 桌面走 agent 座位，嵌套回归环境只看不控，裸 X 走那台 X 自己的 XTEST。
- 只读边界：除面板上明确的按钮外，采集侧不改任何桌面状态；别人的会话、窗口、剪贴板一律不碰。

### 磁盘回收

- 工具：`~/.dsh/bin/dsh-disk-gc.mjs`（默认 dry-run；`--apply` 才删；`--tmp-days N` 默认 7，`--min-age-hours N` 默认 2）；定时 `dsh-disk-gc.timer` 每周日 04:30（`Persistent=true`）。unit 源在 `~/.dsh/deploy/systemd-user/`，用 `deploy/install-systemd-units.sh` 部署。
- 附件是内容寻址且上游没有 GC：按「剩余会话 events 里还提不提得到这个 sha256」判孤儿，且要求 mtime 早于 2h；任一 home 的 `sessions.db` 读不出来就整体 fail closed。
- `~/.dsh/tmp` 按 mtime 过期即可；`dsh-web-launch.sh` 另有一条只清 `dsh-workspace-changes-*` 的人工伤规则。

### 模型目录

- 所有模型（任何项目/工具加载的）一律存放在 `~/.model/<工具或项目名>/`；工具或项目原本的位置只留软链接指回 `~/.model`，实体不入库、不重复拷贝；同一模型的不同量化/版本只保留实际在用的一份（以运行进程、`/proc/<pid>/cwd` 与配置里的引用为准，不靠猜）。
- 2027-01-01 再次清零：当天短暂装过 Qwen4-35B-A3B（~/.model，35G，qwen4-balanced-llama.service，DSH qwen4-local provider @:8081）；用户要求不用本地模型，已删权重、单元、llama-cpp 包、Gemma 残片与 DSH 里的 qwen4-local 配置，全机回到零本地模型。
- 2026-12-30 起本机不保留任何本地模型权重：`~/.model`、`/mnt/Storage/models`、`~/.cache/openviking/models`、HF 缓存、sleep-secret CED、AnatomyWeb 解剖数据、captcha/yolov3 等全部清空；模型类服务改用云端（OpenCode Go 的 embedding `qwen3-embedding-8b` 与 rerank `jev-1.16`）。要重用本地权重得先重下并按上面约定落 `~/.model/`。

### Node 28 实验版与 esbuild（2026-12-27）

- 本机 node 是 `v28.0.0-v8exp-temporal`（带 prerelease 后缀），esbuild 只接受纯 `X.Y.Z` 目标版本号，直接报 `Invalid version`。
- 修法是在调用方归一化：`node${process.versions.node.replace(/[-+].*$/, "")}`。`deepseek-harness` 的 `tsx@4.23.16` 已走 `nub patch`（`patches/tsx@4.23.16.patch` + `patchedDependencies`）；OpenViking `web-studio` 的 `tsx` 与 `vite@7`（bundleConfigFile）是直接改 `node_modules`（npm 重装会丢，升 vite 8 或上游修复后即可去掉）。
