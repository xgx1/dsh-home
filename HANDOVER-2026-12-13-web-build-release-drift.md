# 交接：2026-12-13 web「6 个 required 条目不激活」= 宿主代次 ≠ 磁盘产物

> **一句话**：`nub run build` 换掉了磁盘上的客户端插件 bundle，但长驻的 `dsh web` 进程
> 还把**旧代次的宿主代码和旧插件图**留在内存里 → 老图不发 `ui-react` 行，新 bundle 又
> 全靠这一行提供 React → 所有 `require("react")` 全部 miss，6 个 required 条目连带失败。
> **这种失败只能靠重启宿主修，插件一个都没坏。**

- 机器：Windows（`C:\Users\Admin`），生产树 `~/Project/MyAI/deepseek-harness`
- 用户报的症状（浏览器控制台原样）：

```
Failed to load plugins
web boot: 6 required entries did not activate
@deepseek-ai/dsh-client-ui-react 等 40+ 行: import failed: client-modules:
  require("react/jsx-runtime") missed the module table — not a materialized module,
  and no registered package factory (a build-time externals drift, or a dynamic
  dependency that did not arrive)
```

---

## 1. 根因链（时间线）

| 时刻 | 事件 |
|---|---|
| 11:14:35 | `dsh web --no-open` 启动（PID 13252），加载当时的 `apps/cli/lib` + 组合当时的插件图 |
| 11:16 | 用户改 `profiles/web/cordis.patch.yml`（默认模型 → `ark / deepseek-v4.1-flash-economy / reasoningEffort: max`）。**与本故障无关**，事后验证是生效的 |
| 11:36–11:39 | 仓库被重新构建（`nub run build`）：`apps/cli/lib`、`apps/web/dist`、`packages/**/lib/client.js` 全部换成 0.2.3-alpha.4 / `5ed7aad` |
| 之后 | 老进程继续服务：**HTML/静态资源从磁盘读（新）**，**插件图在内存（旧）** → 代次错配 |

关键代码变化是 `0.2.3-alpha.4` 的 `b5936eaadf feat(client): provide React from the ui-react row instead of the Web shell`：
React / React DOM / TanStack Virtual 从「shell seed 自带」挪到了 `@deepseek-ai/dsh-client-ui-react` 这一行的
`provides` 里（`packages/client/ui-react/lib/client.js` 里能直接看到
`provides:{"react":…,"react/jsx-runtime":…,"react-dom":…,"react-dom/client":…,"@tanstack/react-virtual":…}`）。
行的来源是 `packages/bundle/web-app/cordis.patch.toml:367`。

老进程（alpha.3 时代构建的代码路径）组合出的图里**没有这一行**，新 bundle 又不会自己注册 React →

```
require("react") → 模块表里没有 → 每个 UI 插件 import 失败 → 6 个 required 行失败
→ ui-session-status / remote-access / resources / theme / hmr 继续 pending（等 service）
```

### 判定证据（四项，任一项都能定案）

```powershell
# 1) 宿主在内存里报的 release ≠ 磁盘 package.json
#    页面注入的 __DSH_BOOT__ 里：release={"version":"0.2.3-alpha.3","commit":"0790cfd"}   ← 旧
#    磁盘 ~/Project/MyAI/deepseek-harness/package.json：0.2.3-alpha.4                     ← 新
# 2) 老图 92 条 entry，没有 @deepseek-ai/dsh-client-ui-react；新图 95 条，有
# 3) 磁盘 packages/bundle/web-app/cordis.patch.toml 已有 id = "ui-react"
# 4) 老进程加载的 lib chunk 名与磁盘不一致（日志里 profiles-boot-BdETmqAS.js vs 磁盘 D9mmSori.js）
```

### 为什么三种"看起来像"的原因都不是它

| 候选原因 | 排除依据 |
|---|---|
| stale boot document（`.agents/notes/implemented/bug-fix/2026-12-12-stale-boot-document-recovery.md`） | 那套 `reload once per revision` 救的是「**文档比宿主旧**」；此处是「**宿主比产物旧**」，reload 后还是同一张老图，永远好不了 |
| ui-react 的 bundle 404 / 没构建 | 直接请求部署后的每个广告 URL：`plugins/??@deepseek-ai/dsh-client-ui-react/client.js&rev=…` 及 5 个 chunk 全 200 |
| profile patch 写坏了（默认模型那段） | 重启后现场显示 `DeepSeek V4.1 Flash Economy Max`，说明 patch 语法与 schema 都合法（`reasoningEffort` 是 `agent-default-model` 的合法字段，`packages/core/agent-default-model/src/index.ts:55`） |

## 2. 修法

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\bin\restart-dsh-web.ps1
```

`restart-dsh-web.ps1` 的语义就是「换进程」（WMI worker 脱离任务进程树 + 按 PID 判据等新监听），
本来就是为这类场景写的。本轮结果：`old listener pid=13252` → `OK 3080 listening by pid=14448`。

## 3. 验证（别只看"页面能开"）

用新脚本一次跑完四项判据：

```powershell
# 只校验在跑的宿主（不构建、不重启）
powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\.dsh\bin\build-and-restart-web.ps1 -VerifyOnly
```

本轮实测输出：

```
graph: release=0.2.3-alpha.4 commit=5ed7aad entries=95 batches=3
graph: React provider row @deepseek-ai/dsh-client-ui-react present
graph: 全部 98 个广告 URL 均 200（3 batch combo + 95 row）
dsh-web.log: 本轮回合无 boot 失败
RESULT: OK — 宿主代次与产物一致，启动图完整
```

另做了一次**真实浏览器**端到端（仓库已装 playwright，`channel: 'chrome'` 走本机 Chrome，不需要下载浏览器）：

```
标题 "DSH 本地构建 0.2.3-alpha.4-5ed7aad"，boot 页已消失，输入框在，
console / pageerror / requestfailed / 4xx 全为空，右下角模型 "DeepSeek V4.1 Flash Economy Max"
```

## 4. 工具：`bin/build-and-restart-web.ps1`

构建 → **预检** → 重启 → 校验，一步到底；也可拆开用：

| 用法 | 做什么 |
|---|---|
| （默认） | `nub run build` → 预检 → 重启 → 四项校验 |
| `-SkipBuild` | 不构建，直接预检 + 重启 + 校验（改完 profile 用这个） |
| `-NoRestart` | 构建 + 预检，不动宿主（先看新配置能不能上） |
| `-VerifyOnly` | 只校验正在跑的宿主（不构建、不预检、不重启） |
| `-Force` | 预检不过也硬上 |

### 预检（重启前先把“能解析、能路由”证一遍）

2026-12-13 11:52 实测：main 上的 `profiles/web/cordis.patch.toml` 是 Linux 侧写的，拉到 Windows 后
**当时不可重启**，预检直接把四项全抓出来（也证明它把生产宿主保护住了，没重启）：

```
FAIL 预检: profile bundle 解析不到 → dsh-key-pool（整包被跳过）
FAIL 预检: profile bundle 解析不到 → dsh-auto-continue（整包被跳过）
WARN 预检: patch 目标行不存在 → agent-configs / ui-agent-config（静默无效）
FAIL 预检: provider baseURL 指向 127.0.0.1:5099 但没有进程监听 → 重启后所有模型请求都会失败
WARN 预检: provider 需要 AUTO_ROUTER_KEY，但 .credentials.yaml 与进程环境里都没有
```

后两条是关键：重启后唯一的 llm provider 是 `auto-router`（`http://127.0.0.1:5099`，Linux 侧的
`dsh-auto-router.service` 才起它），Windows 上 5099 没人听 → 页面能开、一发消息就连接失败。
**已解决（见第 6 节）：本机现在自己跑 auto-router**，Windows 专用覆盖层
`cordis.patch.windows.toml` 已删除，两台机器共用 `cordis.patch.toml` 的同一条路线。
预检现在会在 5099 没监听时主动拉起计划任务 `dsh-auto-router`，拉不起来才 FAIL。

## 5. 铁律（新增）

**重建 harness 之后必须重启 dsh-web，并核对「宿主 release == 磁盘 package.json version」。**
用 `bin/build-and-restart-web.ps1`，不要手动 `nub run build` 了事：宿主把 Host 代码和客户端
插件图都缓存在内存里，构建不会换掉它，页面就会以「6 个 required entries did not activate /
require("react/jsx-runtime") missed the module table」的样子挂掉，看着像插件坏了。
**“3080 有响应”不是判据；“release 相等 + 广告 URL 全 200”才是。**
重启前跑预检：**“能开页面”也不等于“能干活”，provider 端口/键缺一个，就是一发消息就失败。**
（2026-12-11 的“重启不再询问”规则不变：预检过了就直接重启，不必再问。）

## 6. 部署：Windows 侧 auto-router（:5099）

`profiles/web/cordis.patch.toml` 里 `llm-pi-ai` 默认 provider 是 `auto-router`
（`http://127.0.0.1:5099/v1`，模型 `auto` / `auto-bg`），Linux 侧由 systemd 单元
`dsh-auto-router.service` 持有；Windows 侧没有这个单元，于是 GUI 的「API 池」页面报
`连不上 auto-router（127.0.0.1:5099）：Failed to fetch`，默认模型也发不出话。
**现在本机自己跑这个路由**，两台机器共用同一条路线，不再用 Windows 专用 patch 覆盖层。

| 文件 | 作用 |
|---|---|
| `bin/auto-router.windows.json` | 本机配置：`credentials` 指本机 `.credentials.yaml`；池里只放实测可用的 `ark`（`ARK_API_KEY`） |
| `bin/auto-router-launch.ps1` | 启动器（`AUTO_ROUTER_CONFIG` 指向上面那份；`-Service` 写 `logs/auto-router.log`；5099 已在听就退，看门狗重入是幂等的） |
| `deploy/windows/dsh-auto-router-task.xml` | 计划任务定义：登录触发首启 + 独立 5 分钟 TimeTrigger 看门狗（与 dsh-web 同构） |
| `deploy/windows/install-dsh-auto-router-task.ps1` | 装/修任务并验收 5099 监听 + `/healthz` |

为什么池里只有 ark：本机 `.credentials.yaml` 里没有 `OPENCODE_GO_API_KEY(_2/_3)`；
`OPENCODE_API_KEY` 打 opencode 网关回 403；`OPEN_DESIGN_GO_API_KEY` 回 402
（`coding_plan_exhausted`，`reset_at` 2026-12-15）；只有 `ARK_API_KEY` 实测 200。
路由器只做转发：请求里的 `model` 会被换成成员自己的模型、`authorization` 换成池内 key，
所以 DSH 侧 `apiKeyEnv = "AUTO_ROUTER_KEY"` 只要是**非空占位值**就行
（已在本机 `.credentials.yaml` 的 `refs:` 里加 `AUTO_ROUTER_KEY: local-auto-router`）。

验收（都是实测过的）：

```
powershell -File %USERPROFILE%\.dsh\deploy\windows\install-dsh-auto-router-task.ps1
  → OK 5099 pid=18884 task=Running next=… / OK /healthz 200 …pools[ark]…
POST /v1/chat/completions {model:"auto"}      → 200，内容正常
GET  /v1/models                               → auto / auto-bg
GET  /status                                  → ark-1 served 随 DSH 会话增长
```

`bin/build-and-restart-web.ps1` 的预检现在把 5099 纳入回归：没监听就**自动**
`Start-ScheduledTask dsh-auto-router` 再等它就绪，起不来才 FAIL。

## 7. 迁移的连带修复（单线 main 切检出留下的坑）

切到 main 后 `~/projects/MyAI/dsh-extensions` 与插件依赖层被清了一遍，现场症状是
「新建会话失败」——不是配置问题，是**模块根本 import 不进来**：

1. **插件 `node_modules/@deepseek-ai/*` 全是悬空软链**（29 个全部指向已删除的
   `deepseek-harness-dev`）→ `dsh-task-manager/tools` 报 `Cannot find package '@deepseek-ai/dsh-tools'`，
   预设 `all` 的 `task-manager-general-tools` 因此 `never started` → `agent-preset/invalid` → 新建会话必失败。
   修：按 `readlink` 把 `deepseek-harness-dev` 改指 `deepseek-harness`；并在 `dsh-extensions/node_modules/@deepseek-ai/`
   把 harness 的 59 个包软链一份（hoisted 解析路径，一次修好所有插件）。
2. **`vendor/dsh-blender-plugin` 没有 `lib/`**（切检出丢了构建产物，`lib/` 不入库）→ 预设里
   `blender (@dsh-external/dsh-blender-plugin): never started`。修：`nub install` 后 `nub run build`
   （runtime → host → client 三步，client 出 `lib/client.js`）。
3. **`plugins/dsh-auto-continue` 没有 `lib/`**，且 `node_modules` 是空的。修：`nub install` + `nub run build`
   （tsdown + `cargo build --release`）。
4. **`@deepseek-ai/dsh-hooks-claude-code` 从 main 的 profile 依赖里掉了**（home 层 `~/.dsh/cordis.patch.toml`
   还挂着这一行）→ 宿主启动 `failed to import`。修：`profiles/web/package.json` 补回 `link:` 依赖 + `nub install`。

修完最后一轮（12:06:32）宿主审计是**干净的**：零 `did not activate`、零 `pending`。
端到端验收（真实 Chrome，不是看页面）：新建会话 → 发「1+1 等于几」→ 9 秒回「1+1=2」，
界面模型 chip `Auto Max`，console/网络零错误，`/status` 里 `ark-1 served` 同步增长。

## 8. 仍未处理

- `cua-windows (@deepseek-ai/dsh-cua-windows): computer use provider "cua-driver-native" is already registered`
  （`dsh-cua` 与 `dsh-cua-windows` 重复注册同一 provider，属插件组合问题，需要人拍板留哪一个；
  它不再是 `did not activate`，因为已经在别的轮次里各自 `_reload` 过）
- `worktree (@deepseek-ai/dsh-experimental-worktree): pending (waiting for service: sandbox)`
- 「API 池」页面失败提示里的 `检查 systemctl --user status dsh-auto-router` 是 Linux 文案
  （文本在 `dsh-key-pool` 的 `lib/client.js` 里，包里没有 `src/`，改它要重打包插件）


