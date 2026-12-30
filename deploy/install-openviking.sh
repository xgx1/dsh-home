#!/usr/bin/env bash
# install-openviking.sh —— 安装/修复 OpenViking uv tool 环境（DSH 长期记忆后端）
#
# 为什么需要它：openviking 0.5.4.dev112 的 vikingbot 在写回编译产物时会传
# edit_source="compile"，而 PyPI 上的 openviking-sdk（>=0.1.17 的最近几版）没有这个字段，
# SDK 会抛 TypeError: Unknown option 'edit_source'，服务端包成 WRITE_FAILED，
# 表现就是 `ov compile --skill <非memory>` 全部失败。
# 仓库自带的 sdk/python（0.1.19.dev112）有这个字段，所以必须把它和 openviking 一起装进 tool env。
#
# 重建 tool env 后必须重启 openviking-server.service，vikingbot 才会用新 SDK。
#
# 运行时配套（不在本脚本里，见 README「OpenViking 记忆后端」）：
#   - ov.conf 的 vlm / rules.compiler 指向 ark Agent Plan，密钥是 ~/.openviking/env 的 ARK_API_KEY；
#   - 重排走 OpenCode Go System One 的 jev-1.16（${OPENCODE_API_KEY}，见 README「OpenViking 记忆后端」）；本机不再有 llama-rerank。
#
# 用法：
#   ./install-openviking.sh --check    # 只检查当前 SDK 是否支持 edit_source
#   ./install-openviking.sh            # 重装 tool env（幂等）+ 重启服务 + 自检
set -euo pipefail

VENDOR="${OPENVIKING_VENDOR:-$HOME/projects/MyAI/dsh-extensions/vendor/OpenViking}"
TOOL_PY="$HOME/.local/share/uv/tools/openviking/bin/python"

check() {
  if [ ! -x "$TOOL_PY" ]; then
    echo "未安装：$TOOL_PY" >&2
    return 1
  fi
  "$TOOL_PY" - <<'PY'
from openviking_sdk.options import BatchWriteOptions
import importlib.metadata as md
ok = 'edit_source' in BatchWriteOptions.__annotations__
print('openviking      ', md.version('openviking'))
print('openviking-sdk  ', md.version('openviking-sdk'))
print('edit_source     ', 'supported' if ok else 'MISSING (compile will fail)')
raise SystemExit(0 if ok else 1)
PY
}

case "${1:-}" in
  --check)
    check
    exit $?
    ;;
esac

[ -d "$VENDOR" ] || { echo "找不到 OpenViking 源码：$VENDOR" >&2; exit 1; }

# 必须带 extras：bot（vikingbot 的 CLI/网关依赖，缺了服务起不来）与 local-embed
# （llama-cpp-python，本地 GGUF 嵌入；缺了向量检索全挂）。裸装主包会把它们一起丢掉。
# --with 再把仓库自带的 SDK 装进同一个 tool env；receipt 记住这三条目录依赖，
# 之后 `uv tool upgrade` 或重建都按同一份锁定，不会退回 PyPI 的 SDK。
uv tool install --python 3.12 --force \
  --with "$VENDOR/sdk/python" \
  "$VENDOR[bot,local-embed]"

systemctl --user restart openviking-server.service
echo "等待 openviking-server 就绪 ..."
for _ in $(seq 1 60); do
  if curl -sf -o /dev/null http://127.0.0.1:10006/health; then break; fi
  sleep 1
done

check
