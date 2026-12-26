# AGENTS.md — DSH 全局规则（用户级）

只放任何工作区都成立的规则；本机端口、~/.dsh 仓库与重启运维写在 MyAI/AGENTS.md，其余见 ~/.dsh/README.md。

## 并行取全信息

独立读/检索放同一个 run_code 里并行（Promise.all）；独立只读命令后台并发，大输出重定向 ~/.dsh/tmp/*.log；先筛关键再展示，看全文才能判断的照旧读全，重要结论写文件。

## 子智能体委派

尽可能把工作交给子智能体，而不是自己串行做完：
- 调研、检索、审计、多文件改动、彼此独立的子任务：第一条可行消息里就用 subagent / subagent_fork / subagent_freehand 并发派发（可继续的用 continuable，放后台等结果）。
- 主智能体只负责拆解、调度、核对与综合；需要子智能体补充或继续时用 send_message 跟进，收齐结果再回复。
- 会话开着智能体团队协作时，用 team_task_* 把任务拆到共享任务板并跟踪进度。
- 只有单步小事（答一个问题、读一个文件）才自己做。

## 模型报错与交接

prefill_cap_refused / 429 / 402 或退避约 1 分钟无输出：停止在当前模型重试，先说明换谁、为什么，再交接更高档模型（workflow 的 agent(prompt,{provider,model}) 带进度与证据，或写 handoff 文档让用户在 GUI 新开会话选模型）。

## 会话产物落点

重定向与临时文件一律绝对路径到 ~/.dsh/tmp/ 或 /tmp/，禁止裸文件名；用完自己清。

## 提交

每次提交都要包含 ~/.dsh：别的仓库提交推送时，同批检查并提交推送 ~/.dsh（规则、文档改动也算），不能只推其它仓。

## GUI / 后台窗口

操作 GUI 应用或改 scoped 输入前先加载技能 background-window-control（desktop-ops 组，细则都在里面）。默认只碰自己的 agent 桌面；用户说「打开程序 / 我来验收 / 我自己看 / 自己点」时开生产桌面并聚焦；重启 niri.service 先问用户。
