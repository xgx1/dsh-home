# ~/.dsh/bin/prod-desktop-env.sh —— 启动 dsh-web 时固定生产桌面（niri fork）环境。
#
# 背景（P0-1，2026-12-17）：dsh-web.service 曾在 drop-in 里设 Environment=BASH_ENV=agent-shell-env.sh，
# 而 dsh-web-launch.sh 是 bash 脚本——非交互 bash 启动时先 source 了钩子，钩子按 WorkingDirectory=/home/sx
# 起了 $HOME 的 agent 桌面，把 AGENT_DESKTOP=1 / WAYLAND_DISPLAY=wayland-5 / DISPLAY=:4 / 死 socket
# 导进 dsh-web 进程（cua 因此操作了错误的/会漂移的桌面，每次重启还多造一个 $HOME 桌面）。
#
# 修法：
#   1) unit 的 ExecStart 用 `/usr/bin/env -u BASH_ENV` 启动 launcher，launcher 自身不再被钩子劫持；
#      launcher 在 pin 完生产环境、exec dsh web 之前才 export BASH_ENV 给 tool-bash 子进程用。
#   2) launcher source 本文件后调用 dsh_prod_env_pin：清掉任何继承来的 agent 桌面变量，
#      按固定名写死生产桌面；socket 没就绪就 fail loud（返回非 0，launcher 退出 3，systemd 重启重试）。
#
# 生效值（2026-12-17 实测）：WAYLAND_DISPLAY=wayland-1 / DISPLAY=:0 /
#   NIRI_SOCKET=/run/user/1000/niri.wayland-1.<niri-pid>.sock（必须活着）。
# 这里固定的是 dsh-web 宿主进程 env；每条 bash 工具命令的 agent 桌面路由仍由 agent-shell-env.sh 负责。

dsh_prod_env_pin() {
  local rt="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  local wait_sec="${DSH_WEB_PROD_WAIT_SEC:-20}"
  local deadline wayland_sock niri_sock s pid

  if [ "${AGENT_DESKTOP:-}" = "1" ] || [ -n "${AGENT_DESKTOP_KEY:-}" ] || [ -n "${AGENT_DESKTOP_NIRI_SOCKET:-}" ]; then
    printf 'dsh-web-launch: WARN 丢弃继承的 agent 桌面环境（AGENT_DESKTOP=%s key=%s wayland=%s display=%s）\n' \
      "${AGENT_DESKTOP:-}" "${AGENT_DESKTOP_KEY:-}" "${WAYLAND_DISPLAY:-}" "${DISPLAY:-}" >&2
  fi
  unset AGENT_DESKTOP AGENT_DESKTOP_KEY AGENT_DESKTOP_WORKSPACE AGENT_DESKTOP_WAYLAND \
        AGENT_DESKTOP_DISPLAY AGENT_DESKTOP_NIRI_SOCKET AGENT_DESKTOP_NIRI_PID \
        AGENT_DESKTOP_PARENT_WAYLAND AGENT_DESKTOP_PARENT_WINDOW AGENT_DESKTOP_FAILED \
        PROD_WAYLAND_DISPLAY PROD_DISPLAY PROD_NIRI_SOCKET \
        WAYLAND_DISPLAY DISPLAY NIRI_SOCKET

  wayland_sock="$rt/wayland-1"
  deadline=$(( $(date +%s) + wait_sec ))
  niri_sock=""
  while :; do
    niri_sock=""
    for s in "$rt"/niri.wayland-1.*.sock; do
      [ -S "$s" ] || continue
      pid="${s##*niri.wayland-1.}"; pid="${pid%.sock}"
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      kill -0 "$pid" 2>/dev/null || continue
      niri_sock="$s"
      break
    done
    if [ -S "$wayland_sock" ] && [ -n "$niri_sock" ]; then
      break
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      break
    fi
    sleep 0.5
  done

  if [ ! -S "$wayland_sock" ]; then
    printf 'dsh-web-launch: ERROR 生产桌面未就绪：%s 不是 socket（生产 niri = wayland-1）\n' "$wayland_sock" >&2
    return 1
  fi
  if [ -z "$niri_sock" ]; then
    printf 'dsh-web-launch: ERROR 生产桌面未就绪：%s/niri.wayland-1.*.sock 没有活着的 niri socket（等了 %ss）\n' "$rt" "$wait_sec" >&2
    return 1
  fi

  export WAYLAND_DISPLAY=wayland-1
  export DISPLAY=:0
  export NIRI_SOCKET="$niri_sock"
  export PROD_WAYLAND_DISPLAY=wayland-1
  export PROD_DISPLAY=:0
  export PROD_NIRI_SOCKET="$niri_sock"
  export XDG_CURRENT_DESKTOP=niri
  export XDG_SESSION_TYPE=wayland
  export CUA_DRIVER_RS_ENABLE_WAYLAND=1
  printf 'dsh-web-launch: 生产桌面已固定 wayland=%s display=%s niri_socket=%s\n' \
    "$WAYLAND_DISPLAY" "$DISPLAY" "$NIRI_SOCKET" >&2
  return 0
}
