#!/usr/bin/env bash
# dsh-web-dev-launch.sh —— DSH 开发实例（:3081）启动入口，由 dsh-web-dev.service 调用。
#
# 与生产的 ~/.dsh/dsh-web-launch.sh 同构，开发实例差别如下：
#   1. DSH_HOME=~/.dsh-dev —— sessions/storages/配置与生产完全隔离
#   2. 跑 worktree 检出的 apps/cli/lib/bin.js（而不是 ~/.local/bin/dsh → 生产检出）
#   3. 端口 3081（生产是 3080）
set -e
source "$HOME/.dsh/dsh-env.sh"          # 只导出 .credentials.yaml 里的 *_API_KEY
export DSH_HOME="$HOME/.dsh-dev"
export NODE_COMPILE_CACHE="$HOME/.cache/dsh-node-dev"
# 仅开发实例覆盖 Helix.desktop，显式分配终端；保留原 XDG 数据路径与默认关联。
export XDG_DATA_DIRS="$DSH_HOME/native-open:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
# cua-driver native 与 dsh-web 同进程，要操作 Wayland 窗口必须注入显示环境（同生产）。
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
export DISPLAY="${DISPLAY:-:0}"
export CUA_DRIVER_RS_ENABLE_WAYLAND=1
export XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-niri}"
export XDG_SESSION_TYPE="${XDG_SESSION_TYPE:-wayland}"
# 固定入口 token（packages/host/authentication-token 读 DSH_WEB_TOKEN）：
# 重启后打印的链接不变，已经开着的标签页不会因为换 token 全部 401。
# 值存在不入库的 .web-token 里（repo 是公开的，别把 token 写进这个脚本）。
WEB_TOKEN_FILE="$HOME/.dsh-dev/.web-token"
if [ ! -s "$WEB_TOKEN_FILE" ]; then
  head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=
' > "$WEB_TOKEN_FILE"
  chmod 600 "$WEB_TOKEN_FILE"
fi
export DSH_WEB_TOKEN="$(cat "$WEB_TOKEN_FILE")"
# 2026-12-11：与生产实例同构，起 MCP 前先预热 zvec-grep 共享 daemon（共用 ~/.dsh 的
# 预热脚本与 flock 锁，冷启动时三个实例排队而非互相踩）。失败不阻塞启动。
# shellcheck source=/dev/null
[ -r "$HOME/.dsh/bin/zvec-warm.sh" ] && source "$HOME/.dsh/bin/zvec-warm.sh" && dsh_warm_zvec
exec node "$HOME/projects/MyAI/deepseek-harness-dev/apps/cli/lib/bin.js" web --port 3081 --no-open
