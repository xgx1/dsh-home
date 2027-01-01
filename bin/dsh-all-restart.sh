#!/usr/bin/env bash
# dsh-all-restart.sh —— 重启 dsh web 实例（10001）并自检。
#
# 为什么要有正式脚本（2026-12-11 复盘）：
#   之前是让会话里的 agent 写 /tmp/dsh-all-restart.sh 再 `setsid nohup` 执行。
#   setsid 只换进程组，**换不掉 cgroup**：脚本仍留在 dsh 会话的 systemd-run
#   transient scope 里，于是它自己发起的 `systemctl --user restart` 顺带把自己所在的
#   scope 回收，脚本在打印「重启结果/自检」之前就被杀掉 —— 现场留下的
#   /tmp/dsh-all-restart.log 只有 `rsync paused` / `rsync resumed` 两行，没有任何
#   重启结果，用户端只看到「dsh 突然全崩了」。
#   现在脚本自身再入到独立的 transient service（systemd-run --user，独立 cgroup），
#   调用方立刻返回，脚本跑完写日志，可事后追责。
#
# 用法：
#   dsh-all-restart.sh                 # 默认重启 dsh-web.service（当前唯一实例）
#   dsh-all-restart.sh --no-pause-rsync
#   dsh-all-restart.sh dsh-web.service # 只重启指定 unit（可多个）
#
# 日志：~/.dsh/logs/dsh-all-restart.log（每次运行清空，保留最后一次完整记录）
# 退出码：内部 0 全部就绪 / 1 有实例没起来；前台调用立即返回 0（结果看日志末行）
set -uo pipefail

SELF=$(readlink -f "${BASH_SOURCE[0]}")
LOG_DIR="$HOME/.dsh/logs"
LOG="$LOG_DIR/dsh-all-restart.log"
ALL_UNITS=(dsh-web.service)
ALL_PORTS=(10001)

# ── 参数 ────────────────────────────────────────────────────────────────────
PAUSE_RSYNC=1
UNITS=()
for arg in "$@"; do
  case "$arg" in
    --no-pause-rsync) PAUSE_RSYNC=0 ;;
    -h|--help) sed -n '2,20p' "$SELF"; exit 0 ;;
    -*)
      printf 'dsh-all-restart: 未知参数 %s\n' "$arg" >&2
      exit 2
      ;;
    *) UNITS+=("$arg") ;;
  esac
done
if [ ${#UNITS[@]} -eq 0 ]; then
  UNITS=("${ALL_UNITS[@]}")
fi
PORTS=()
for u in "${UNITS[@]}"; do
  case "$u" in
    dsh-web.service) PORTS+=(10001) ;;
    *) PORTS+=(0) ;;
  esac
done

# ── 重启前 TOML 语法 + 关键字段预检（防手抖写坏配置全线崩盘）───────────────
PATCH_TOML="${DSH_HOME:-$HOME/.dsh}/profiles/web/cordis.patch.toml"
LAST_GOOD="${DSH_HOME:-$HOME/.dsh}/tmp/cordis.patch.toml.last-good"
validate_patch_toml() {
  [ -f "$PATCH_TOML" ] || return 0
  python3 - "$PATCH_TOML" <<'PY'
import sys, tomllib
p = sys.argv[1]
try:
    with open(p, "rb") as f:
        data = tomllib.load(f)
except Exception as e:
    print(f"dsh-all-restart: TOML 语法校验失败 ({p}): {e}", file=sys.stderr)
    sys.exit(1)
entries = data.get("entry")
if not isinstance(entries, list) or len(entries) == 0:
    print(f"dsh-all-restart: {p} 缺少 [[entry]] 配置列表", file=sys.stderr)
    sys.exit(1)
PY
}
if [ -z "${DSH_ALL_RESTART_DETACHED:-}" ]; then
  if ! validate_patch_toml; then
    printf 'dsh-all-restart: 拒绝重启（请先修复 %s）\n' "$PATCH_TOML" >&2
    exit 1
  fi
  mkdir -p "$LOG_DIR"
  if command -v systemd-run >/dev/null 2>&1 \
    && systemd-run --user --quiet --collect --unit="dsh-all-restart-$$-$(date +%s)" \
        --description "dsh: restart ${UNITS[*]} and self-check" \
        --setenv=DSH_ALL_RESTART_DETACHED=1 \
        --working-directory="$HOME" \
        -- "$SELF" "$@" 2>/dev/null; then
    printf 'dsh-all-restart: 已在独立 systemd unit 中运行，日志 %s\n' "$LOG"
    exit 0
  fi
  # 兜底：systemd-run 不可用时降级为 setsid（仍有被父 scope 回收的风险，会打警告）
  printf 'dsh-all-restart: warning: systemd-run 不可用，降级为 setsid（可能被父 scope 回收）\n' >&2
  export DSH_ALL_RESTART_DETACHED=1
  exec setsid --fork "$SELF" "$@"
fi

# ── 以下在独立 unit 中执行 ─────────────────────────────────────────────────
: > "$LOG"
log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*" | tee -a "$LOG"; }

RSYNC_PAT='rsync -a --info=progress2 /home/sx/'
RSYNC_PAUSED=0
pause_rsync() {
  [ "$PAUSE_RSYNC" -eq 1 ] || return 0
  [ "$RSYNC_PAUSED" -eq 0 ] || return 0
  local p n=0
  for p in $(pgrep -f "$RSYNC_PAT" 2>/dev/null); do
    kill -STOP "$p" 2>/dev/null && n=$((n + 1))
  done
  RSYNC_PAUSED=1
  log "rsync paused (stopped=$n)"
}
resume_rsync() {
  [ "$PAUSE_RSYNC" -eq 1 ] || return 0
  [ "$RSYNC_PAUSED" -eq 1 ] || return 0
  RSYNC_PAUSED=0
  local p n=0
  for p in $(pgrep -f "$RSYNC_PAT" 2>/dev/null); do
    kill -CONT "$p" 2>/dev/null && n=$((n + 1))
  done
  log "rsync resumed (continued=$n)"
}
trap 'resume_rsync' EXIT
trap 'resume_rsync; log "aborted by signal"; exit 130' INT TERM

started=$(date +%s)
log "units=${UNITS[*]}"

# 自检只看本次重启之后的日志（旧实现用 --since "-5 min"，会把上一次启动的告警算进来）
since=$(date '+%Y-%m-%d %H:%M:%S')

pause_rsync

# 停 -> 起 分开做，避免 systemd 把 restart 拆成一堆并行 stop 的同时又起新进程
log "stopping... ${UNITS[*]}"
systemctl --user stop "${UNITS[@]}" >>"$LOG" 2>&1
log "starting... ${UNITS[*]}"
systemctl --user start "${UNITS[@]}" >>"$LOG" 2>&1
log "restarts issued"

# ── 就绪检查：目标端口返回非 000（401 = 需要 token，属于正常）──────────
deadline=$((SECONDS + 180))
ready=0
while [ $SECONDS -lt $deadline ]; do
  ready=1
  line=""
  for i in "${!PORTS[@]}"; do
    port=${PORTS[$i]}
    if [ "$port" = 0 ]; then
      code=skip
    else
      code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$port/" 2>/dev/null)
      code=${code:-000}
      [ "$code" != 000 ] || ready=0
    fi
    line="$line ${port}=${code}"
  done
  log "wait:${line}"
  [ "$ready" -eq 1 ] && break
  sleep 2
done

# ── 自检前等待 loader 激活完成 ─────────────────────────────────────────────
# 端口一监听就返回非 000，但插件导入/激活在端口就绪之后 1~2s 才结束并打印
# "did not activate"（2027-01-01 复盘：dsh-context-groups 缺 smol-toml 时
# 端口 10:17:46 就绪、自检 10:17:46 记 warnings=0，10:17:47 才报插件失败）。
# 因此先等 journal 里出现本次启动的 "dsh web: http://"（激活完成标志）或超时，
# 再留 2s 给收尾日志。
settle_deadline=$((SECONDS + 30))
for i in "${!UNITS[@]}"; do
  unit=${UNITS[$i]}
  while [ $SECONDS -lt $settle_deadline ]; do
    journalctl --user -u "$unit" --since "$since" --no-pager 2>/dev/null \
      | grep -q 'dsh web: http://' && break
    sleep 1
  done
done
sleep 2

# ── 自检 ───────────────────────────────────────────────────────────────────
fail=0
for i in "${!UNITS[@]}"; do
  unit=${UNITS[$i]}
  port=${PORTS[$i]}
  state=$(systemctl --user is-active "$unit" 2>/dev/null)
  warn=$(journalctl --user -u "$unit" --since "$since" --no-pager 2>/dev/null \
    | grep -cE 'did not activate|failed to import|Cannot find package|timed out waiting for')
  log "unit=$unit state=$state port=$port warnings=$warn"
  [ "$state" = active ] || fail=1
  # 有插件没激活就不算「重启成功」：显式记 FAILED 暴露问题
  [ "$warn" -eq 0 ] || fail=1
done
if [ "$ready" -eq 1 ] && [ "$fail" -eq 0 ] && [ -f "$PATCH_TOML" ]; then
  mkdir -p "$(dirname "$LAST_GOOD")"
  cp -f "$PATCH_TOML" "$LAST_GOOD" 2>/dev/null || true
  log "saved last-good config -> $LAST_GOOD"
elif [ "$ready" -eq 0 ] && [ -f "$LAST_GOOD" ] && [ -f "$PATCH_TOML" ] && ! cmp -s "$PATCH_TOML" "$LAST_GOOD"; then
  log "ERROR: health check failed; rolling back $PATCH_TOML from $LAST_GOOD"
  cp -f "$PATCH_TOML" "$PATCH_TOML.failed-$(date +%Y%m%d-%H%M%S)" 2>/dev/null || true
  cp -f "$LAST_GOOD" "$PATCH_TOML"
  systemctl --user restart "${UNITS[@]}" >>"$LOG" 2>&1 || true
  sleep 5
  log "rollback restart issued"
fi
if systemctl --user list-unit-files xerj.service --no-legend 2>/dev/null | grep -q '^xerj.service'; then
  if curl -fsS --max-time 3 http://127.0.0.1:9200/ >/dev/null 2>&1; then
    log "xerj: ready"
  else
    log "xerj: NOT ready"
    fail=1
  fi
fi

resume_rsync
duration=$(( $(date +%s) - started ))
if [ "$fail" -eq 0 ] && [ "$ready" -eq 1 ]; then
  log "done in ${duration}s: all instances up"
  exit 0
fi
log "done in ${duration}s: FAILED (ready=$ready fail=$fail)"
exit 1
