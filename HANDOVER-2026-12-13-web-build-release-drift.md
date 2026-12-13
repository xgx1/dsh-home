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
**所以现在 3080 上那个能用的进程（11:43 从迁移前的 YAML 配置启动）先别换；**
改法二选一（需人拍板）：① 在 TOML 里补回 Windows 自己用的 provider（`ark`）并把
`agent-default-model` 指回 `ark / deepseek-v4.1-flash-economy / reasoningEffort = "max"`；
② 在 Windows 上真跑起 auto-router（需要 `AUTO_ROUTER_KEY` 与号池配置）。
附带：`profiles/web/package.json` 新挂的 `dsh-key-pool` / `dsh-auto-continue` 在本机
`~/projects/MyAI/dsh-extensions/plugins/` 下不存在（`dump-config` 报“整包被跳过”）。

## 5. 铁律（新增）

**重建 harness 之后必须重启 dsh-web，并核对「宿主 release == 磁盘 package.json version」。**
用 `bin/build-and-restart-web.ps1`，不要手动 `nub run build` 了事：宿主把 Host 代码和客户端
插件图都缓存在内存里，构建不会换掉它，页面就会以「6 个 required entries did not activate /
require("react/jsx-runtime") missed the module table」的样子挂掉，看着像插件坏了。
**“3080 有响应”不是判据；“release 相等 + 广告 URL 全 200”才是。**
重启前跑预检：**“能开页面”也不等于“能干活”，provider 端口/键缺一个，就是一发消息就失败。**
（2026-12-11 的“重启不再询问”规则不变：预检过了就直接重启，不必再问。）

## 6. 本轮遗留（与本故障无关，未动）

- 宿主侧 `dsh: warning: 2 entries did not activate`：
  - `worktree (@deepseek-ai/dsh-experimental-worktree): pending (waiting for service: sandbox)`
  - `cua-windows (@deepseek-ai/dsh-cua-windows): computer use provider "cua-driver-native" is already registered`
    （`dsh-cua` 与 `dsh-cua-windows` 重复注册同一 provider，属插件组合问题，需要人拍板留哪一个）
- 迁移前的 `profiles/web/cordis.patch.yml`（含 11:16 那次未提交的 `ark / deepseek-v4.1-flash-economy /
  reasoningEffort: max` 默认模型改动）已随 “单线 main” 切检出消失（未提交内容无法从 git 找回）；
  要恢复就按第 4 节 ① 改 TOML。

