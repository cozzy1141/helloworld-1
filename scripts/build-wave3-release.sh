#!/usr/bin/env bash
# Build the live Wave 3 app and atomically switch public/index.html to it.
set -euo pipefail
cd "$(dirname "$0")/.."

# Build into a fresh isolated directory so stale bundles left in public/assets
# (especially older wave3-app-*.js entries that also contain the marker) can
# never be mistaken for this build's entry.
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/oa-wave3-release.XXXXXX")
cleanup() { rm -rf "$build_dir"; }
trap cleanup EXIT

npm run build:wave3 -- --outDir "$build_dir"
entry=$(python3 scripts/wave3_entry.py select --dir "$build_dir/assets")
built="$build_dir/assets/$entry"
test -f "$built"

for stale in moxuna WorkBuddy; do
  if grep -qi "$stale" "$built"; then
    echo "release bundle still carries $stale; refusing to copy/switch" >&2
    exit 1
  fi
done

mkdir -p public/assets
cp -a "$build_dir/assets/." public/assets/
bundle="public/assets/$entry"
test -f "$bundle"

# 入口形态不固定：历史是 index-<hash>.js，已切换过的是 wave3-app-<hash>.js。
# 统一按「唯一的 type="module" + src="/assets/*.js" 入口行」改写，0 个或多于 1 个都报错退出。
python3 scripts/wave3_entry.py switch --index public/index.html --entry "$entry"

live=$(python3 scripts/wave3_entry.py resolve --index public/index.html)
test "$live" = "$entry"
test -f "public/assets/$live"
printf 'wave3 release entry: /assets/%s\n' "$live"
printf 'wave3 release sha256: '
sha256sum "$bundle" | cut -d' ' -f1
