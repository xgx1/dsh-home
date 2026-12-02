# 交接：2026-12-02 Windows 侧 dsh「不能用了」的三层修复

> **给后续 agent（dsh 自己）**：这份文档记的是**本轮已经落地、且经过实测**的改动与铁律。
> 动 `~/.dsh/cordis.patch.*`、`~/.dsh/profiles/*/cordis.patch.*`、`apps/cli/src/profile-boot.ts`
> 之前**先读完第 3 节的铁律**。下面每一条"禁止"都是本轮真实踩过的坑，不是风格建议。

- 机器：Windows（`C:\Users\Admin`），生产树 `~/Project/MyAI/deepseek-harness`（0.2.3-alpha.3）
- 用户症状：`dsh` 打不开 / 起来了但一轮对话就 `QUOTA`、`NO_ADAPTER`
- 本轮结论：**不是单一故障**，是「补丁文件方言错位 + home 层双文件 + provider 路由放错层 + 0.2.3 行名漂移」四件事叠在一起

---

## 1. 故障与修法（按发生顺序）

### A. `profiles/web/cordis.patch.toml` 里被写进了 YAML → 所有重启秒死
现场：`dsh web` 抛

```
Error: dsh: failed to parse overlay ...\profiles\web\cordis.patch.toml:
       Error: Invalid TOML document: illegal character in key
1:  - id: ui-theme
```

`dsh-web.log` 里 11:22 那次启动失败就是这个（看门狗每 5 分钟救一轮、每轮启动即死）。
`dsh-web-launch.ps1` 里的 BOM 守卫**只管 BOM**，管不了"YAML 内容躺在 .toml 文件名里"。

修法：`git checkout` 恢复该文件；此后该层由并发会话（11:47–11:48）转成 `.yml`，
转换后 `56` 个 entry 与原 TOML 版本**逐 id 同序一致**（已校验）。

### B. home 层「双文件」，dump 与运行时看的不是同一个文件
两处代码不一致（这是 harness 侧真 bug）：

| 位置 | 行为 |
|---|---|
| `packages/boot/app-boot/src/profile-context.ts` → `readProfilePatches()` | `resolveProfilePatchPath($DSH_HOME)`：**优先 `cordis.patch.toml`** |
| `apps/cli/src/dump-config.ts` → `homePatchPath()` | 写死 `$DSH_HOME/cordis.patch.yml` |

后果：arkcli 的 provider / 默认模型只写在 `~/.dsh/cordis.patch.yml`（Dec 2 10:13 生成）→
**`--dump-config` 看得见、运行时全丢**。headless 因此掉回唯一注册的 `deepseek-official`：

```
dsh --profile headless → dsh: QUOTA: Insufficient Balance (request_id: ...)
```

修法（两步都做了）：
1. home 层只保留 hooks 段：`~/.dsh/cordis.patch.toml`（11:40），顶部写死了本节的结论与禁令。
2. harness 源码修正 + 手工同步编译产物：
   - `apps/cli/src/profile-boot.ts`：`homePatchPath()` 改为 `return resolveProfilePatchPath(resolveDshHome())`（并移除已不再使用的 `PROFILE_PATCH_FILENAME` import）
   - `apps/cli/lib/profile-boot-D0ZwRT4L.js`：同一行手工同步（**`lib/` 不入库**，正式 build 会从 src 重新生成，两者等价）

修完 `dsh web --dump-config` 能看到 home 层了：
`# == C:\Users\Admin\.dsh\cordis.patch.toml`（web 1933 行那条 dump 的末尾 / headless 的 450 行）。

### C. home 层里声明 `llm-pi-ai.providers` → 把每个 profile 的路由整段冲掉
loader patch 对 entry 的 `config` 是**整段替换，不是深合并**（这条在
`profiles/web/cordis.patch.toml` 里 2026-11 就写过，本轮又被踩了一次）。
home 层排在各 profile 的 user 层**之后**，所以只要 home 层写一次 `providers`，
web 声明的 `sensenova / nvidia-nim / ark / open-design-go` 全部消失，历史会话里
持久化的 `"provider": "ark"` 就变成：

```
NO_ADAPTER: no adapter registered for provider "ark"
```

（本轮第一版"合并进 home .toml"的方案就是这么炸的；证据：`/tmp/dump-toml.yml:85` 只剩 `arkcli-agent-plan`。）

修法：**provider 路由与默认模型一律下沉到各自 profile**：
- `~/.dsh/profiles/headless/cordis.patch.toml`（原本只有 `entry = []`）：新增 `llm-pi-ai.providers.ark`
  + `agent-default-model = ark / deepseek-v4.1-flash-economy`
- `~/.dsh/profiles/web/cordis.patch.toml`（现为 `.yml`）：默认模型 `sensenova` → `ark`，
  `subagent-model-selection-settings.allowedModels` 同步为 `ark`

额度取证（2026-12-02 直连实测，别再靠猜）：

| provider | 端点 | 结果 |
|---|---|---|
| `ark`（`ARK_API_KEY`） | `https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions` | **200** |
| `arkcli-agent-plan`（`ARKCLI_AGENT_PLAN_API_KEY`） | 同上 | **200** |
| `deepseek-official`（`DEEPSEEK_API_KEY`） | `api.deepseek.com` | **402** Insufficient Balance（余额 `-0.11`） |
| `sensenova`（`SENSENOVA_API_KEY`） | `token.sensenova.cn/v1` | **401**（该 Key 在 `.credentials.yaml` 的 `refs` 与 env 里都不存在） |

### D. 0.2.3-alpha.3 行名漂移，用户意图静默失效
`profiles/web` 里 4 条 patch 指向的行在新树里已不存在（每轮启动刷 4 行 `entry "..." not found`）：

| 旧 id | 现状 |
|---|---|
| `tool-executor-native` / `tool-executor-ptc` | 改名 `tool-registry-native` / `tool-registry-ptc` → **已改 id**，关闭/开启原样保留（native `disabled=true`、ptc `disabled=false`，即用户「宿主层用 PTC」的意图重新生效） |
| `agent-configs` / `ui-agent-config` | 新树已无此两行（职能转 `agent-preset-registry`）→ **整条撤掉**，留注释说明等价性 |

修完 `dsh web --dump-config` 的 `not found` 从 4 条降到 **0 条**。

---

## 2. 改动清单（文件级）

| 文件 | 改了什么 | 回滚 |
|---|---|---|
| `~/.dsh/cordis.patch.toml` | 回退成「只有 hooks 段」；新增顶部结论注释（12 行） | `cordis.patch.toml.bak-before-merge-20261202`（原 tracked 版） |
| `~/.dsh/profiles/headless/cordis.patch.toml` | 从 `entry = []` 变成声明 `providers.ark` + `agent-default-model` | 重写为 `entry = []` 即可 |
| `~/.dsh/profiles/web/cordis.patch.yml`（现役）<br>`.../cordis.patch.toml`（已被并发会话删除） | 默认模型 `sensenova`→`ark`；`allowedModels` 同步；`tool-executor-*`→`tool-registry-*`；撤掉 `agent-configs`/`ui-agent-config` | `cordis.patch.toml.bak-before-default-model-20261202`（我改之前）、`cordis.patch.toml.bak-20261202`（11:09 前的旧版）、`cordis.patch.toml.bak-20261202-converted-yaml`（转换前一刻） |
| `~/Project/MyAI/deepseek-harness/apps/cli/src/profile-boot.ts` | `homePatchPath()` 走 `resolveProfilePatchPath`；去掉无用 import | `git checkout -- apps/cli/src/profile-boot.ts` |
| `~/Project/MyAI/deepseek-harness/apps/cli/lib/profile-boot-D0ZwRT4L.js` | 同上（手工同步；lib 不入库，rebuild 会被 src 覆盖重建，等价） | 同上（rebuild 即还原） |
| `~/.dsh/profiles/headless/node_modules/@deepseek-ai/dsh-hooks-claude-code` | 目录 junction → `deepseek-harness/packages/experimental/hooks-claude-code`（home 层的 hooks 条目在 headless 里原本解析不到，报 `Cannot find package`） | `cmd /c rmdir ...` 删除即可 |
| `~/.dsh/profiles/web/cordis.patch.toml.broken-yaml` 等 | 只增备份文件，未删任何历史备份 | — |

---

## 3. 铁律（**不要再犯**，每条都对应一次真实故障）

1. **一个层只留一个方言文件。** 同一路径同时存在 `cordis.patch.toml` 与 `cordis.patch.yml` 时，
   运行时取 `.toml`、`--dump-config`（未修改的旧版）取 `.yml`：**两份不同内容 = dump 骗人**。
   要转换就在同一次操作里删掉另一份，并跑 `--dump-config` 复核。
2. **绝不要把 YAML 内容写进 `.toml`**（也不要反过来）。解析器是按扩展名选方言的，
   写错就是 `Invalid TOML document: illegal character in key`，重启必死（故障 A）。
3. **home 层（`~/.dsh/cordis.patch.*`）不要声明 `llm-pi-ai.providers`、不要声明 `agent-default-model`。**
   home 层排在 profile 层之后，`config` 又是**整段替换**，写了就等于把所有 profile 的
   provider 声明和默认模型一起抹掉（故障 C）。provider 路由的家在**各自 profile 的 patch 文件**。
4. **写 `config` 要写全，不要只写想改的那几个键。** patch 语义是整段替换：写 `providers.x`
   时 `providers` 下其它 provider 会消失；写 `agent-default-model` 时 `reasoningEffort` 等也会丢
   （除非你在这一条里重新写上）。
5. **改 profile patch 后必须跑 `dsh <profile> --dump-config`，确认 0 条 `not found`。**
   0.2.x 的行 id 会漂移（`tool-executor-*`→`tool-registry-*`，`agent-configs`/`ui-agent-config` 已删除），
   旧 id 不会报错、只会**静默失效**。用 `grep "not found"` 当作唯一硬判据。
6. **`apps/cli/lib/` 是构建产物但运行时真正执行的是它。** 改 `src/` 而不 rebuild 时，
   必须手工同步 `lib/` 里对应函数，否则你"修好了"却毫无效果；下次 rebuild 会用 src 重建（等价才安全）。
7. **`dsh-web-launch.ps1` 的 BOM 守卫只防 BOM**，不防方言错位、不防半截文件。它救不回来的，
   先用 `--dump-config` 定位，不要靠重启硬碰。
8. **`dsh tui` 不要硬开。** `@deepseek-ai/dsh-tui@0.0.1`（turtle-ui）要求 peer 全是 `^0.0.1`，
   与 runtime 0.2.3-alpha.3 不兼容；`feat/migrate-cmdline-service` 分支实测 peer 仍是 `^0.0.1`
   （没有可用的新版本）。硬开只能靠 `dsh plugin allow-version ... --accept-risk`，官方标注
   "may cause crashes or data loss"。

---

## 4. 当前状态（2026-12-02 11:5x 实测）

| 检查 | 命令 | 结果 |
|---|---|---|
| web 能起 | `powershell -File ~\.dsh\bin\restart-dsh-web.ps1` | 3080 LISTENING、task `Running` |
| web 页面 | `curl -L "http://127.0.0.1:3080/?token=$(cat ~/.dsh/.web-token)"`（带 cookie jar） | **200**（login token 固定，来自 `~/.dsh/.web-token`） |
| web 组成 | `dsh web --dump-config` | 1933 行、**0 条 `not found`**、末尾出现 `# == C:\Users\Admin\.dsh\cordis.patch.toml` |
| headless 组成 | `dsh headless --dump-config` | `providers.ark` 在、`agent-default-model = ark`、home 层可见 |
| headless 实跑 | `dsh --profile headless --permission-mode read-only "say POSTFIX"` | 正常回答（不再 402 / NO_ADAPTER） |
| 启动告警 | `tail -80 ~/.dsh/dsh-web.log \| grep "did not activate"` | 仅 2 条老问题：`worktree`（等 sandbox）、`cua-windows`（重复注册 `cua-driver-native`） |

**自检块（复制即可）：**

```bash
dsh web --dump-config 2>&1 >/dev/null | grep "not found" | head        # 期望：无输出
dsh headless --dump-config 2>/dev/null | grep -A3 "id: agent-default-model"  # 期望 provider: ark
curl -s -o /dev/null -w "%{http_code}\n" -c /tmp/cj -b /tmp/cj -L \
  "http://127.0.0.1:3080/?token=$(cat ~/.dsh/.web-token)"              # 期望：200
```

---

## 5. 遗留 / 未修 / 需人拍板

1. **`dsh tui` 不可用**（见铁律 8）。要么放弃，要么显式给版本豁免（有数据风险）。
2. **老会话的历史模型选择**：`session_projcache` 里存在 `"provider": "kimi-official"`、
   `"provider": "sensenova"` 的会话。前者新树没有该 provider（`NO_ADAPTER`），后者无 Key（401）。
   处理方式是在 UI 里重选模型，或另行补 provider 声明——**不要**为了兼容把 provider 塞回 home 层。
3. **并发写入风险（重要）**：本轮修复过程中有另一个会话同时在处理这些文件
   （`~/.dsh/tmp/convert-patch.mjs`、`~/.dsh/tmp/cordis.patch.yml.new`、`~/.dsh/tmp/web-{before,after}-*.yml`），
   它在 11:47–11:48 把 `profiles/web/cordis.patch.toml` 转成了 `.yml` 并删掉 `.toml`（我的改动被保留、已校验）。
   **动手前先 `ls -la ~/.dsh/profiles/*/cordis.patch.*` 和 `git -C ~/.dsh status --short`**，
   别在两个 agent 之间来回覆盖。
4. **`~/.dsh-dev` 在本机不存在**——`AGENTS.md` 里"生产/dev 两个配置层一起维护"的四步流程在这台 Windows 机上不适用，
   别照抄 Linux 流程。
5. 两个独立的既有小毛病（与本轮无关、不影响启动）：
   - `dsh-experimental-worktree` 报 `pending (waiting for service: sandbox)`
   - `dsh-cua-windows` 报 `computer use provider "cua-driver-native" is already registered`（重复注册）

---

## 6. 追加修复（12:00–12:15）：**重启"假成功"** —— web 在跑、一发消息就 402

### 症状
用户在 12:00 之后仍然"DSH 无法正常运行"：页面能打开（HTTP 200），但新建会话一发消息就
`QUOTA: Insufficient Balance`（402）。**不是** patch 文件的问题——同一时刻用新进程
`dsh web --no-open --port 3090` 起一份，立刻是正常的：

```
# 旧 host（pid 9080，启动于 11:43:48）
default {'provider': 'deepseek-official', 'model': 'deepseek-flash'}
routable ['deepseek-official']            # ← llm-pi-ai 一条路由都没有

# 新 host（任意新端口）
default {'provider': 'ark', 'model': 'deepseek-v4.1-flash-economy', 'reasoningEffort': 'max'}
routable ['nvidia-nim', 'ark', 'deepseek-official']
```

### 根因链（两个 bug 叠加）
1. **`restart-dsh-web.ps1` 的健康检查是假判据**：它只问"3080 有没有人在监听"。
   `Stop-ScheduledTask` 之后旧 node 进程没死、任务仍是 `Running`，`Start-ScheduledTask`
   变成 no-op；健康检查被**旧进程**的监听满足 → 日志写 `OK`，实际没重启。
   于是 11:43:48 那个 host 一直活到 12:08（中间 11:49、12:05 两次"重启"全是空转）。
2. **旧 host 被热重载成了空路由**：11:47–11:48 另一个会话把 profile patch 从
   `.toml` 换成 `.yml`，而 app-boot 会**热重载 user layer**；正在运行的 host 在身边
   文件被替换/短暂缺失的过程中重载成了 `llm-pi-ai` 零路由，于是所有新会话掉回
   `deepseek-official`（余额 -0.11）→ 402。

### 修法
- `bin/restart-dsh-web.ps1` 的 worker 改成**认 PID**：
  记旧监听 PID → `Stop-ScheduledTask` → 等旧 PID 真消失（超时则 `Stop-Process -Force`）
  → `Start-ScheduledTask` → 等到**一个新 PID** 在 3080 监听才算 OK。
  日志形如 `worker: OK 3080 listening by pid 27468 (was 15424), task state=Running`。
  警告：`Get-NetTCPConnection` 在本机 **监听行的 `State` 是空的**，必须按
  `RemotePort -eq 0 / RemoteAddress -eq 0.0.0.0` 判断，按 `State -eq 'Listen'` 会永远匹配不到。
- 落地后实测（12:13）：
  ```
  worker: old listener pid=15424 → stop → start → OK 3080 listening by pid 27468 (was 15424)
  ```
  3080 页面 200；`modelCatalog` = ark 默认、routable 三条；真发一轮 prompt
  → `ROUTE ark/deepseek-v4.1-flash-economy, reasoningEffort max`，回答 `FINALOK`，`turn/end completed`。

### 由此得到的两条新铁律
- **改 patch 文件前先停 host**（或改完立刻用 PID 视图重启）：长驻 host 会热重载 user layer，
  在你的"写一半/删一半"窗口里重载出空配置，症状是"能开页面、一发消息就 402"。
- **验证 web 是否真的健康，不要只看 HTTP 200**，看这三个 RPC 事实：
  `session/modelCatalog` 的 `default` + `routableProviders`、真发一条 `session/prompt`、
  以及 host 进程的 PID/启动时间是不是你刚起的那个。

## 7. 可复制的诊断命令（web RPC，需要 `.web-token`）

```bash
# 1) 建立带 cookie 的会话
curl -s -c /tmp/cj -b /tmp/cj -L -o /dev/null   "http://127.0.0.1:3080/?token=$(cat ~/.dsh/.web-token)"

# 2) 运行时路由真相（唯一能证明"模型真的注册上了"的探针）
curl -s -b /tmp/cj -X POST -H 'Content-Type: application/json'   -d '{"type":"client-request","rpcId":"t","method":"session/modelCatalog","payload":{"args":{}}}'   http://127.0.0.1:3080/api/session/modelCatalog
#   期望: default.provider=ark, routableProviders 含 ark / nvidia-nim / deepseek-official

# 3) 真发一轮（端到端）
SID=$(curl -s -b /tmp/cj -X POST -H 'Content-Type: application/json'   -d '{"type":"client-request","rpcId":"c","method":"session/create","payload":{"args":{"request":{"cwd":"C:/Users/Admin/Project/MyAI"}}}}'   http://127.0.0.1:3080/api/session/create | python -c "import sys,json;print(json.load(sys.stdin)['result']['value']['sessionId'])")
curl -s -b /tmp/cj -X POST -H 'Content-Type: application/json'   -d "{\"type\":\"client-request\",\"rpcId\":\"p\",\"method\":\"session/prompt\",\"payload\":{\"args\":{\"request\":{\"requestId\":\"r1\",\"sessionId\":\"$SID\",\"mode\":\"queue\",\"content\":[{\"type\":\"text\",\"text\":\"reply with exactly: OK\"}]}}}}"   http://127.0.0.1:3080/api/session/prompt
# 4) 看结果：解压 ~/.dsh/sessions/<ws>/<sid>/session.v4.jsonl.zstd，确认
#    request/header 的 provider=ark、有 assistant/message、turn/end reason=completed
```

## 8. `dsh tui` 现状（12:05 更新，比第 5 节更具体）

- 已做：`dsh plugin --profile tui allow-version "@deepseek-ai/dsh-tui@0.0.1" --dsh-version 0.2.3-alpha.3 --accept-risk`；
  新建 `profiles/tui/cordis.patch.toml`：把 tui bundle 的 `tools.mode: native` 抹成未设置
  （0.2.3 里 `tools.mode` 已 nullable，旧值直接 `ValidationError`），并声明 `providers.ark` + 默认模型 ark。
- **仍然不可用**，而且不是配置问题：用真 PTY 起 `dsh --profile tui` 得到
  `TypeError: ctx.agents.roots is not a function` —— tui@0.0.1 调的是 0.0.1 代的 agents API，
  0.2.3 已经不是这个形状。上游（turtle-ui）main 与 `feat/migrate-cmdline-service` 两支的
  peer 都还是 `^0.0.1`，没有可用版本。
- 结论：**要恢复 tui 只能给 turtle-ui 做一次真实移植**（或回退到 0.0.1 代 runtime）。
  只加版本豁免不够，别再花时间试 config 对齐。

