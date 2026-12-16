#!/usr/bin/env bash
# dsh-watch 值守守护：monitor.mjs 意外退出（非截止时间）则 5 秒后重启；到截止时间正常退出则守护也退出。
# 2026-12-16 00:39 monitor 在 WAL 短读后以 exit 0 静默退出过一次（Restart=on-failure 兜不住），故加本守护。
# 2026-12-16 起 monitor 遇 WAL 短读 / 轮次超时会 exit 1；只有 exitReason==deadline 的退出才算正常收工。
WATCH_DIR=/home/sx/dsh-watch
MONITOR=/home/sx/.dsh/bin/dsh-watch/monitor.mjs
while true; do
  echo "[$(date -Is)] supervisor: starting $MONITOR"
  /usr/bin/node "$MONITOR"
  code=$?
  reason=$(/usr/bin/node -e "try{const s=JSON.parse(require('fs').readFileSync('$WATCH_DIR/state.json','utf8'));console.log((s.exitReason==='deadline' && Date.now()-s.exitedAt<120000)?'deadline':'other')}catch{console.log('other')}")
  if [ "$reason" = "deadline" ]; then
    echo "[$(date -Is)] supervisor: monitor reached deadline (code=$code); supervisor exiting"
    exit 0
  fi
  echo "[$(date -Is)] supervisor: monitor exited code=$code (reason=$reason); restart in 5s"
  sleep 5
done
