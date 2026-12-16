#!/usr/bin/env bash
set -e
source "$HOME/.dsh/dsh-env.sh"
# 2026-12-16：固定 web 入口 token（代码里 DSH_WEB_TOKEN 的用途就是重启后链接不变）。
# 此前每个进程随机生成、只打一行到 journal；journal 轮转很快（10:10 已被清到当天 10:10 起），
# dsh-watch 值守脚本抓不到 token，就开始报 no token for prod、不再审计会话。
export DSH_WEB_TOKEN="$(cat "$HOME/.dsh/.web-token")"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
# 2026-09-22 用户指示：cua-driver native 与 dsh-web 同进程，要操作 Wayland 窗口必须注入显示环境。
# WAYLAND_DISPLAY=wayland-1（生产 niri fork 的 socket /run/user/1000/wayland-1）；DISPLAY=:0 保留作 X11 兜底。
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
export DISPLAY="${DISPLAY:-:0}"
# 2026-09-22 追加：cua-driver 0.28.0 的原生 Wayland 后端是 opt-in（health_report 明示），
# 不设则 X11 通道枚举不到 Wayland 原生窗口（Chrome 已 --ozone-platform=wayland）。
export CUA_DRIVER_RS_ENABLE_WAYLAND=1
# 2026-09-22 再补：cua-driver 按 XDG_CURRENT_DESKTOP 识别 compositor，认不出就走 Hyprland 分支并报
# "production Hyprland input plugin is unavailable"（实测 bring_to_front/hotkey 拒绝）。
# 2026-12-04 改：回退值从 Hyprland 改成 niri——本机早就不跑 Hyprland 了（生产是 niri fork，
# systemd --user 里也是 XDG_CURRENT_DESKTOP=niri），留旧值只会在环境断掉时指错分支。
# XDG_SESSION_TYPE 一并带上，供 libei/portal 通道识别会话类型。
export XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-niri}"
export XDG_SESSION_TYPE="${XDG_SESSION_TYPE:-wayland}"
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
exec dsh web --port 10001 --no-open
