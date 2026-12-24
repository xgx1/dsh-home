#!/usr/bin/env bash
# dsh-auto-evolution：夜间自进化编排器（run|report|status|catalog）。
set -euo pipefail
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
PLUGIN="/mnt/Storage/projects/MyAI/dsh-extensions/plugins/dsh-auto-evolution"
# 路径在两个等价挂载下都存在；优先 /mnt/Storage/projects/MyAI（realpath 一致）
exec /home/sx/.local/bin/node "$PLUGIN/orchestrator/cli.mjs" "$@"
