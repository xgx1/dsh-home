#!/usr/bin/env bash
set -e
# P0-1（2026-12-17）：systemd unit 以 `env -u BASH_ENV` 启动本脚本，因此本脚本作为非交互 bash
# 不会再先 source agent-shell-env.sh（旧 drop-in 的 BASH_ENV 会让 WorkingDirectory=/home/sx 的 launcher
# 造出 $HOME agent 桌面并把 wayland-5/:4 导进 dsh-web 进程）。这里再 unset 一次是防御：即使手工
# 从带 BASH_ENV 的 shell 调起本脚本，后面的 dsh_prod_env_pin 也会清掉被污染的显示变量并固定生产值。
unset BASH_ENV
source "$HOME/.dsh/dsh-env.sh"
# 2026-12-16：固定 web 入口 token（代码里 DSH_WEB_TOKEN 的用途就是重启后链接不变）。
# 此前每个进程随机生成、只打一行到 journal；journal 轮转很快（10:10 已被清到当天 10:10 起），
# dsh-watch 值守脚本抓不到 token，就开始报 no token for prod、不再审计会话。
export DSH_WEB_TOKEN="$(cat "$HOME/.dsh/.web-token")"
# 2026-12-24：node/npm/npx 已换成自建预览版（V8 指针压缩 + Temporal + full-ICU + LTO，
# tag v8pc-temporal），装在此目录；PATH 预置它就位，dsh 的 `#!/usr/bin/env node` 与子进程都用新 Node。
export PATH="/home/sx/.local/share/node-runtime/node-v28.0.0-nightly202612231083142e48-v8pc-temporal-linux-x64/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
# 2026-12-17 P0-1：固定生产桌面环境（wayland-1 / :0 / 活着的 niri.wayland-1.*.sock）。
# 不再用 ${VAR:-默认} 继承：被 BASH_ENV 钩子污染时那个默认不会生效（实测 wayland-5 被留下）。
# 生产桌面 socket 没就绪会 fail loud（非 0 → 退出 3，systemd 每 3s 重启重试）。
# shellcheck source=/dev/null
[ -r "$HOME/.dsh/bin/prod-desktop-env.sh" ] || { echo "dsh-web-launch: FATAL 缺少 $HOME/.dsh/bin/prod-desktop-env.sh" >&2; exit 3; }
source "$HOME/.dsh/bin/prod-desktop-env.sh"
if ! dsh_prod_env_pin; then
  echo "dsh-web-launch: FATAL 生产桌面环境未就绪，拒绝启动（不让 dsh-web 用错的/死掉的桌面跑）" >&2
  exit 3
fi
# 2026-10-24：/tmp 是 32G tmpfs（size=50% RAM，Arch tmp.mount 带 usrquota）。当天约 22G 修复样本
# 落进 /tmp 后用户 tmpfs 配额到顶，而 run_code（PTC）每次 spawn 前必须写
# /tmp/dsh-subprocess-launch-*/launch-request.json（subprocess-local/src/runner-protocol.ts:104），
# 内核以 EDQUOT(122) 拒绝 —— libuv 1.52 的 errno 名表没有 EDQUOT，于是报成
# “worker spawn failed: code=UNKNOWN errno=-122 syscall=write”，整个 run_code 工具全挂。
# 把临时目录挪到大盘（/mnt/Storage，btrfs）：PTC 启动文件、输出 spill、shell-activity 不再和内存盘抢配额。
# 目录不可用时静默回退 /tmp，保证服务一定能起来。
if [ -d /mnt/Storage/tmp ] && [ -w /mnt/Storage/tmp ]; then
  export TMPDIR=/mnt/Storage/tmp
  # 2026-11-16：这些临时目录只增不减（当天量到 128 个 dsh-workspace-changes 共 7.6G，
  # 盘已 98%）。重启时清 7 天前的快照与 1 天前的空目录（保守值：不确定回滚功能会不会用到）。
  find /mnt/Storage/tmp -maxdepth 1 -mindepth 1 -name 'dsh-workspace-changes-*' -mtime +7 -exec rm -rf {} + 2>/dev/null
  find /mnt/Storage/tmp -maxdepth 1 -mindepth 1 -type d -empty -mtime +1 -delete 2>/dev/null
fi
# 2026-12-11：起 MCP 客户端前先串行预热 zvec-grep 共享 daemon（见 zvec-warm.sh 顶部的
# 冷启动超时复盘）。预热失败不阻塞启动；三个实例靠 flock 排队，不会互相抢。
# shellcheck source=/dev/null
[ -r "$HOME/.dsh/bin/zvec-warm.sh" ] && source "$HOME/.dsh/bin/zvec-warm.sh" && dsh_warm_zvec
# P0-1：只从这一行开始给子 bash（tool-bash / terminal）导钩子；dsh-web 进程 env 带 BASH_ENV 是刻意的。
export BASH_ENV="$HOME/.dsh/bin/agent-shell-env.sh"
# 2026-12-23：11:13 dsh-web Node 堆 OOM（MemoryPeak≈4.8GiB，默认 V8 heap≈4.1GiB）→ 显式 8GiB 堆上限。
# 2026-12-24：换成 V8 指针压缩构建后，--max-old-space-size=8192 会被 V8 钳到 ~4GiB（cage 上限）；
#   保留此行为以后换回非指针压缩 Node 时仍有效。回滚：改 PATH 回系统 /usr/bin/node 并重启 dsh-web。
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=8192"
exec dsh web --port 10001 --no-open
