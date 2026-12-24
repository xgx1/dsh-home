# ~/.dsh/bin/agent-shell-env.sh —— 让 agent 会话里的 GUI 默认落到它自己的嵌套桌面。
#
# 怎么生效（2026-12-17 P0-1 起）：dsh-web-launch.sh 在固定好生产桌面环境、exec dsh web 之前
# export BASH_ENV=%h/.dsh/bin/agent-shell-env.sh（systemd unit 用 `env -u BASH_ENV` 起 launcher，
# 所以 launcher 自身不会再被本钩子劫持；旧的 dsh-web.service.d/agent-desktop.conf 已删）。
# 于是每条 bash 工具命令（非交互 bash）启动时都会 source 这里。
#
# 做什么：按当前工作区找到（必要时拉起）这个会话的 agent 桌面，导出
#   WAYLAND_DISPLAY / DISPLAY / NIRI_SOCKET  →  新开的 GUI 全落在那个桌面里，
# 人的桌面一个窗口都不会多。生产桌面的值另存成 PROD_*，用 prod-niri / prod-x 调。
# 工作区根是 git worktree 时归一到主仓根（任务台 worktree 否则每个都单开一个桌面）；
# 工作区根是 $HOME 时不建桌面（退出钩子，fail-closed）。
#
# 关掉：AGENT_DESKTOP=0 <命令>（单条命令不进 agent 桌面）

[ -n "${_DSH_AGENT_SHELL_ENV:-}" ] && return 0
_DSH_AGENT_SHELL_ENV=1

# UE 的 UnrealBuildTool/MSBuild 每跑一次都会留下 27 个 /nodeReuse:true 的 dotnet 工人（合计 1~3GB，不退），
# 会话频繁跑 UnrealEditor-Cmd 时几分钟就攒到 10GB+；禁掉 MSBuild 节点复用。
export MSBUILDDISABLENODEREUSE=1

# 记下生产桌面的值。**不要从当前环境继承着算**：这层 shell 可能已经被钩子改成了
# agent 桌面（WAYLAND_DISPLAY=wayland-3、DISPLAY=:9），继承下来就把"生产"记错了。
# 本机生产桌面固定是 wayland-1 / :0，niri socket 用活着的那个 glob 出来。
PROD_DISPLAY="${PROD_DISPLAY:-}"
if [ -z "$PROD_DISPLAY" ] || [ ! -S "/tmp/.X11-unix/X${PROD_DISPLAY#:}" ]; then
  PROD_DISPLAY=":0"
fi
if [ -S /run/user/1000/wayland-1 ]; then
  PROD_WAYLAND_DISPLAY="wayland-1"
else
  PROD_WAYLAND_DISPLAY="${PROD_WAYLAND_DISPLAY:-${WAYLAND_DISPLAY:-wayland-1}}"
fi
if [ -z "${PROD_NIRI_SOCKET:-}" ] || [ ! -S "${PROD_NIRI_SOCKET}" ]; then
  for _s in /run/user/1000/niri.wayland-1.*.sock; do
    [ -S "$_s" ] && PROD_NIRI_SOCKET="$_s"
  done
fi
export PROD_DISPLAY PROD_WAYLAND_DISPLAY PROD_NIRI_SOCKET

case "${AGENT_DESKTOP:-1}" in
  0|no|off|false) return 0 ;;
esac

_adesk_bin="$HOME/.dsh/bin/agent-desktop.py"
[ -f "$_adesk_bin" ] || return 0

_adesk_root() {
  local d home start i
  d="$(pwd -P 2>/dev/null || pwd)"
  start="$d"
  home="$(cd "$HOME" 2>/dev/null && pwd -P 2>/dev/null || printf '%s' "$HOME")"
  i=0
  while [ "$i" -lt 12 ]; do
    if [ "$d" = "$home" ]; then printf '%s' "$home"; return 0; fi
    if [ -e "$d/.git" ] || [ -e "$d/AGENTS.md" ] || [ -e "$d/.dsh" ]; then
      printf '%s' "$d"; return 0
    fi
    [ "$d" = "/" ] && break
    d="$(dirname "$d")"
    i=$((i + 1))
  done
  printf '%s' "$start"
}

# git worktree（.git 是文件）归一到主仓根：读 gitdir / commondir（与 agent-desktop.py、
# dsh-scoped-input 插件里的归一逻辑保持一致）。
_adesk_normalize_root() {
  local root="$1" gitdir rel main
  if [ -f "$root/.git" ]; then
    gitdir="$(sed -n 's/^gitdir: //p' "$root/.git" 2>/dev/null | head -n 1)"
    if [ -n "$gitdir" ]; then
      case "$gitdir" in /*) ;; *) gitdir="$root/$gitdir" ;; esac
      if [ -f "$gitdir/commondir" ]; then
        rel="$(head -n 1 "$gitdir/commondir" 2>/dev/null)"
        case "$rel" in
          '') ;;
          /*) gitdir="$rel" ;;
          *) gitdir="$gitdir/$rel" ;;
        esac
        gitdir="$(cd "$gitdir" 2>/dev/null && pwd -P 2>/dev/null || printf '%s' "$gitdir")"
      fi
      case "$gitdir" in
        */.git/modules/*) root="${gitdir%%/.git/modules/*}" ;;
        *)
          if [ "$(basename "$gitdir")" = ".git" ]; then
            root="$(dirname "$gitdir")"
          fi ;;
      esac
    fi
  fi
  main="$(cd "$root" 2>/dev/null && pwd -P 2>/dev/null)"
  printf '%s' "${main:-$root}"
}

_adesk_ws="$(_adesk_root)"
_adesk_ws="$(_adesk_normalize_root "$_adesk_ws")"
_adesk_home="$(cd "$HOME" 2>/dev/null && pwd -P 2>/dev/null || printf '%s' "$HOME")"

# $HOME 不是工作区：不建桌面（dsh-web 启动曾被钩子以 /home/sx 造出 ws-35ee529f），fail-closed。
if [ -z "$_adesk_ws" ] || [ "$_adesk_ws" = "$_adesk_home" ]; then
  unset WAYLAND_DISPLAY DISPLAY NIRI_SOCKET AGENT_DESKTOP_KEY AGENT_DESKTOP_WORKSPACE \
        AGENT_DESKTOP_NIRI_SOCKET AGENT_DESKTOP_NIRI_PID AGENT_DESKTOP_WAYLAND \
        AGENT_DESKTOP_DISPLAY AGENT_DESKTOP_PARENT_WAYLAND AGENT_DESKTOP_PARENT_WINDOW
  export AGENT_DESKTOP=0 AGENT_DESKTOP_SKIP_HOME=1
  return 0
fi

_adesk_key="ws-$(printf '%s' "$_adesk_ws" | md5sum | cut -c1-8)"
_adesk_dir="$HOME/.dsh/agent-desktops/$_adesk_key"

_adesk_load_env() {
  unset AGENT_DESKTOP_NIRI_PID AGENT_DESKTOP_KEY
  [ -r "$_adesk_dir/env.sh" ] && . "$_adesk_dir/env.sh"
}

# 桌面进程还活着且属于当前工作区才算数：避免继承父 shell 里另一个工作区的 PID。
_adesk_alive() {
  [ "${AGENT_DESKTOP_KEY:-}" = "$_adesk_key" ] && [ -n "${AGENT_DESKTOP_NIRI_PID:-}" ] && kill -0 "$AGENT_DESKTOP_NIRI_PID" 2>/dev/null
}

_adesk_load_env
if ! _adesk_alive; then
  if command -v python3 >/dev/null 2>&1; then
    python3 "$_adesk_bin" up --key "$_adesk_key" --workspace "$_adesk_ws" --quiet >/dev/null 2>&1
    _adesk_load_env
  fi
fi

if _adesk_alive; then
  unset AGENT_DESKTOP_FAILED
  export AGENT_DESKTOP=1 AGENT_DESKTOP_KEY="$_adesk_key" \
         AGENT_DESKTOP_WORKSPACE="$_adesk_ws"
  mkdir -p "$_adesk_dir" 2>/dev/null
  date +%s > "$_adesk_dir/heartbeat" 2>/dev/null
else
  # 拉不起来就把死 socket 从环境里摘掉，且绝不回退生产桌面（fail-closed），
  # 防止 GUI 意外落到人的屏幕上；确实要操作生产桌面请显式用 prod-niri / prod-x 或 AGENT_DESKTOP=0。
  unset WAYLAND_DISPLAY DISPLAY NIRI_SOCKET
  export AGENT_DESKTOP=0 AGENT_DESKTOP_FAILED=1
  printf 'agent-shell-env: agent 桌面（%s）未就绪，已清空显示变量（未回退生产桌面，避免污染屏幕）\n' "$_adesk_key" >&2
fi

return 0
