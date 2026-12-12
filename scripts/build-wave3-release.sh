#!/usr/bin/env bash
# Build the live Wave 3 app and atomically switch public/index.html to it.
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build:wave3

mapfile -t bundles < <(find public/assets -maxdepth 1 -type f -name 'wave3-app-*.js' -printf '%f\n' | sort)
if [ "${#bundles[@]}" -lt 1 ]; then
  echo 'release build produced no wave3-app bundle' >&2
  exit 1
fi
entry=""
for candidate in "${bundles[@]}"; do
  if grep -q 'mcp-server-retry' "public/assets/$candidate"; then
    entry="$candidate"
    break
  fi
done
if [ -z "$entry" ]; then
  echo 'release bundle lacks mcp-server-retry; candidates:' >&2
  printf ' - %s\n' "${bundles[@]}" >&2
  exit 1
fi
bundle="public/assets/$entry"

# 入口形态不固定：历史是 index-<hash>.js，已切换过的是 wave3-app-<hash>.js。
# 统一按「唯一的 type="module" + src="/assets/*.js" 入口行」改写，0 个或多于 1 个都报错退出。
python3 scripts/wave3_entry.py switch --index public/index.html --entry "$entry"

live=$(python3 scripts/wave3_entry.py resolve --index public/index.html)
test "$live" = "$entry"
test -f "public/assets/$live"
for stale in moxuna WorkBuddy; do
  if grep -qi "$stale" "$bundle"; then
    echo "release bundle still carries $stale; refusing to switch" >&2
    exit 1
  fi
done
printf 'wave3 release entry: /assets/%s\n' "$live"
printf 'wave3 release sha256: '
sha256sum "$bundle" | cut -d' ' -f1
