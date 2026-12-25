#!/usr/bin/env bash
# DSH Task Manager v3 — Three-state Mode Toggle & Waybar Status Script
# - flock debounce against rapid key presses
# - v1 Cookie Jar authentication via curl -K - (stdin URL, NEVER exposes token in ps/cmdline)
# - Atomic POST /plugins/dsh-task-manager/mode {"action":"cycle"|"set"}
# - swaync in-place notification + waybar RTMIN+12 refresh + --status Waybar JSON
set -euo pipefail

HOST="${DSH_MODE_HOST:-127.0.0.1}"
PORT="${DSH_MODE_PORT:-10001}"
ACTION="cycle"
SET_MODE=""
STATUS_ONLY=0
DRY_RUN=0
WAYBAR_SIG="${DSH_WAYBAR_SIG:-12}"

usage() {
  cat <<'EOF'
Usage: dsh-mode-toggle.sh [OPTIONS]
  (default)             Cycle mode atomically: auto_by_time -> locked_manual -> locked_auto
  --set <MODE>          Set explicit mode: auto_by_time | locked_manual | locked_auto
  --status              Query current mode and print Waybar JSON ({text, tooltip, class, alt})
  --port <PORT>         Target DSH web port (default: 10001; e.g. --port 10025 for stage)
  --host <HOST>         Target host (default: 127.0.0.1)
  --dry-run             Print planned request without calling server
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --status)
      STATUS_ONLY=1
      shift
      ;;
    --set)
      ACTION="set"
      SET_MODE="${2:-}"
      if [[ -z "$SET_MODE" ]]; then
        echo "error: --set requires a mode value" >&2
        exit 2
      fi
      shift 2
      ;;
    --port)
      PORT="${2:-}"
      if [[ ! "$PORT" =~ ^[0-9]+$ ]]; then
        echo "error: --port must be numeric" >&2
        exit 2
      fi
      shift 2
      ;;
    --host)
      HOST="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

BASE_URL="http://${HOST}:${PORT}"
MODE_URL="${BASE_URL}/plugins/dsh-task-manager/mode"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}"
mkdir -p "$CACHE_DIR"
COOKIE_JAR="${CACHE_DIR}/dsh-mode-${PORT}.cookie"
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}"
LOCK_FILE="${RUNTIME_DIR}/dsh-mode-toggle-${PORT}.lock"

resolve_token() {
  if [[ -n "${DSH_WEB_TOKEN:-}" ]]; then
    printf '%s' "$DSH_WEB_TOKEN"
    return 0
  fi
  local candidate
  for candidate in "${DSH_HOME:-$HOME/.dsh-refactor}/.web-token" "$HOME/.dsh/.web-token"; do
    if [[ -r "$candidate" ]]; then
      tr -d '\r\n' < "$candidate"
      return 0
    fi
  done
  return 1
}

refresh_cookie() {
  local token
  token="$(resolve_token)" || return 1
  [[ -n "$token" ]] || return 1
  umask 077
  touch "$COOKIE_JAR"
  chmod 600 "$COOKIE_JAR" 2>/dev/null || true
  # Pass URL with token strictly via curl -K - stdin so token never appears in ps/cmdline.
  printf 'url = "%s/?token=%s"\n' "$BASE_URL" "$token" \
    | curl -sS --max-time 5 -K - -c "$COOKIE_JAR" -o /dev/null
}

api_request() {
  local method="$1"
  local payload="${2:-}"
  local tmp_out http_code
  tmp_out="$(mktemp)"
  trap 'rm -f "$tmp_out"' RETURN

  if [[ ! -s "$COOKIE_JAR" ]]; then
    refresh_cookie || true
  fi

  local attempt
  for attempt in 1 2; do
    if [[ "$method" == "GET" ]]; then
      http_code="$(curl -sS --max-time 5 -b "$COOKIE_JAR" -c "$COOKIE_JAR" -w '%{http_code}' -o "$tmp_out" "$MODE_URL" || printf '000')"
    else
      http_code="$(curl -sS --max-time 5 -b "$COOKIE_JAR" -c "$COOKIE_JAR" -X POST -H 'Content-Type: application/json' -d "$payload" -w '%{http_code}' -o "$tmp_out" "$MODE_URL" || printf '000')"
    fi
    if [[ "$http_code" == "401" && "$attempt" == "1" ]]; then
      refresh_cookie || break
      continue
    fi
    break
  done

  if [[ "$http_code" != "200" ]]; then
    local err_body
    err_body="$(head -c 240 "$tmp_out" 2>/dev/null || true)"
    printf 'HTTP %s: %s\n' "$http_code" "$err_body" >&2
    return 1
  fi
  cat "$tmp_out"
}

emit_waybar_json() {
  local json_in="$1"
  python3 - "$json_in" <<'PY'
import json, sys
raw = sys.argv[1]
try:
    d = json.loads(raw)
except Exception:
    print(json.dumps({"text": "⚠ DSH离线", "tooltip": "无法连接 DSH 任务台", "class": "offline", "alt": "offline"}, ensure_ascii=False))
    sys.exit(0)
mode = d.get("mode", "auto_by_time")
eff = d.get("effectiveMode", "manual")
label = d.get("label", mode)
slots = ", ".join(f"{int(h):02d}:00" for h in d.get("acceptanceSlots", [7, 11, 14, 19]))
ws = int(d.get("workStartHour", 8))
we = int(d.get("workEndHour", 20))
icon = {"auto_by_time": "🤖", "locked_manual": "✋", "locked_auto": "⚡"}.get(mode, "🤖")
cls = "manual" if eff == "manual" else "auto"
tooltip = f"模式: {label} ({mode})\n当前生效: {eff}\n人工时段: {ws:02d}:00-{we:02d}:00\n4档验收: {slots}"
print(json.dumps({"text": f"{icon} {label}", "tooltip": tooltip, "class": [mode, cls], "alt": mode}, ensure_ascii=False))
PY
}

notify_user() {
  local urgency="$1"
  local summary="$2"
  local body="$3"
  if command -v notify-send >/dev/null 2>&1; then
    notify-send -a 'DSH 任务台' -h string:x-canonical-private-synchronous:dsh-mode -u "$urgency" "$summary" "$body" 2>/dev/null || true
  fi
}

if [[ "$DRY_RUN" == "1" ]]; then
  if [[ "$STATUS_ONLY" == "1" ]]; then
    printf 'DRY-RUN GET %s (cookie=%s)\n' "$MODE_URL" "$COOKIE_JAR"
  elif [[ "$ACTION" == "set" ]]; then
    printf 'DRY-RUN POST %s {"action":"set","mode":"%s"} (cookie=%s, lock=%s)\n' "$MODE_URL" "$SET_MODE" "$COOKIE_JAR" "$LOCK_FILE"
  else
    printf 'DRY-RUN POST %s {"action":"cycle"} (cookie=%s, lock=%s)\n' "$MODE_URL" "$COOKIE_JAR" "$LOCK_FILE"
  fi
  exit 0
fi

if [[ "$STATUS_ONLY" == "1" ]]; then
  if resp="$(api_request GET 2>/dev/null)"; then
    emit_waybar_json "$resp"
  else
    emit_waybar_json ""
  fi
  exit 0
fi

# Non-blocking flock debounce against rapid double-tap on hotkey
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  exit 0
fi

if [[ "$ACTION" == "set" ]]; then
  PAYLOAD="$(printf '{"action":"set","mode":"%s","updatedBy":"hotkey"}' "$SET_MODE")"
else
  PAYLOAD='{"action":"cycle","updatedBy":"hotkey"}'
fi

if resp="$(api_request POST "$PAYLOAD")"; then
  label="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("label", d.get("mode","?")))' "$resp" 2>/dev/null || printf '已切换')"
  detail="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(f"当前生效: {d.get(\"effectiveMode\",\"?\")} | 下一验收档: {d.get(\"nextAcceptanceSlot\",\"-\")}:00")' "$resp" 2>/dev/null || printf '')"
  notify_user normal "模式已切换：${label}" "$detail"
  pkill -RTMIN+"${WAYBAR_SIG}" waybar 2>/dev/null || true
  printf '%s\n' "$resp"
else
  notify_user critical "DSH 模式切换失败" "无法访问 ${MODE_URL}（服务未响应或鉴权失败）"
  exit 1
fi
