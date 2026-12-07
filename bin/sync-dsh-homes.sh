#!/usr/bin/env bash
# Sync shared config composition from ~/.dsh (main) to ~/.dsh-dev (dev) and ~/.dsh-desktop (desktop).
# Usage: sync-dsh-homes.sh [--check | --apply | --verify]
set -euo pipefail

SRC="${DSH_MAIN_HOME:-/home/sx/.dsh}"
DEV="${DSH_DEV_HOME:-/home/sx/.dsh-dev}"
DESK="${DSH_DESKTOP_HOME:-/home/sx/.dsh-desktop}"

FILES=(
  "cordis.patch.toml"
  "profiles/web/cordis.toml"
  "profiles/web/cordis.patch.toml"
  "profiles/web/.npmrc"
  "profiles/web/package.json"
)

render_file() {
  local target="$1" rel="$2" src="$SRC/$2"
  if [[ "$rel" != "profiles/web/package.json" ]]; then
    cat "$src"
    return
  fi
  case "$target" in
    dev)
      sed -e 's|deepseek-harness/|deepseek-harness-dev/|g' \
          -e 's|dsh-extensions/plugins/|dsh-extensions-dev/plugins/|g' "$src"
      ;;
    desktop)
      sed -e 's|deepseek-harness/|deepseek-harness-desktop/|g' "$src"
      ;;
    *) cat "$src" ;;
  esac
}

do_check() {
  local drift=0
  for pair in "dev:$DEV" "desktop:$DESK"; do
    local name="${pair%%:*}" dir="${pair#*:}"
    if [[ -e "$dir/profiles/headless" ]]; then
      echo "DRIFT [$name]: obsolete profiles/headless/ still exists" >&2
      drift=1
    fi
    for rel in "${FILES[@]}"; do
      if ! diff -u <(render_file "$name" "$rel") "$dir/$rel"; then
        echo "DRIFT [$name]: $rel differs from $SRC" >&2
        drift=1
      fi
    done
  done
  if (( drift == 0 )); then
    echo "OK: ~/.dsh, ~/.dsh-dev, and ~/.dsh-desktop are in sync (0 drift)."
  fi
  return $drift
}

do_apply() {
  for pair in "dev:$DEV" "desktop:$DESK"; do
    local name="${pair%%:*}" dir="${pair#*:}"
    for rel in "${FILES[@]}"; do
      mkdir -p "$(dirname "$dir/$rel")"
      render_file "$name" "$rel" > "$dir/$rel"
    done
    echo "SYNCED [$name] -> $dir"
  done
}

do_verify() {
  local failed=0
  for spec in \
    "main:$SRC:/home/sx/projects/MyAI/deepseek-harness" \
    "dev:$DEV:/home/sx/projects/MyAI/deepseek-harness-dev" \
    "desktop:$DESK:/home/sx/projects/MyAI/deepseek-harness-desktop"; do
    IFS=: read -r name home repo <<< "$spec"
    local out
    if ! out=$(env -u all_proxy DSH_HOME="$home" node "$repo/apps/cli/lib/bin.js" --profile web --dump-config 2>&1); then
      echo "FAIL [$name]: --dump-config exited non-zero" >&2
      echo "$out" | tail -n 30 >&2
      failed=1
      continue
    fi
    if grep -Eq 'skipping profile bundle|did not activate|failed to import' <<< "$out"; then
      echo "FAIL [$name]: bundle/activation warnings detected" >&2
      grep -En 'skipping profile bundle|did not activate|failed to import' <<< "$out" >&2
      failed=1
    else
      echo "OK [$name]: --dump-config clean (exit 0, 0 bundle warnings)"
    fi
  done
  return $failed
}

case "${1:---check}" in
  --check)  do_check ;;
  --apply)  do_apply ;;
  --verify) do_verify ;;
  *) echo "Usage: $0 [--check | --apply | --verify]" >&2; exit 2 ;;
esac
