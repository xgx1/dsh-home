#!/usr/bin/env bash
# dsh-watch 值守守护：monitor.mjs 一退出就 5 秒后重启。
# 2026-12-16 起 monitor 不再「到点自杀」：班次窗口（20:40 开班 / 次日 07:00 收班）在进程内部生效，窗口外只做健康检查。
# 下面 exitReason==='deadline' 的判断只为兼容历史 state 保留，新逻辑不会再写这个值。
# 2026-12-16 00:39 monitor 在 WAL 短读后以 exit 0 静默退出过一次（Restart=on-failure 兜不住），故加本守护。
# 2026-12-16 起 monitor 遇 WAL 短读 / 轮次超时会 exit 1；只有 exitReason==deadline 的退出才算正常收工。
WATCH_DIR=/home/sx/dsh-watch
MONITOR=/home/sx/.dsh/bin/dsh-watch/monitor.mjs
while true; do
  echo "[$(date -Is)] supervisor: starting $MONITOR"
  /home/sx/.local/bin/node "$MONITOR"
  code=$?
  reason=$(/home/sx/.local/bin/node -e "try{const s=JSON.parse(require('fs').readFileSync('$WATCH_DIR/state.json','utf8'));console.log((s.exitReason==='deadline' && Date.now()-s.exitedAt<120000)?'deadline':'other')}catch{console.log('other')}")
  if [ "$reason" = "deadline" ]; then
    echo "[$(date -Is)] supervisor: monitor reached deadline (code=$code); supervisor exiting"
    exit 0
  fi
  echo "[$(date -Is)] supervisor: monitor exited code=$code (reason=$reason); restart in 5s"
  sleep 5
done
