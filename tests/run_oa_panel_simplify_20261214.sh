#!/usr/bin/env bash
# OA panel/simplify iteration (2026-12-14): compile src + this iteration's test
# and run it with Node. Same harness shape as the other run_oa_*.sh runners.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-panel-simplify-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_panel_simplify_20261214.test.tsx \
  tests/oa_wave3_app_backtest.test.tsx \
  --outDir "$OUT" \
  --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --jsx react-jsx \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"
cp -r skills eslint-rules scripts "$OUT/" 2>/dev/null || true
cp -r src/. "$OUT/src/"

export OA_REPO_ROOT="$OUT"
node --test \
  "$OUT/tests/oa_panel_simplify_20261214.test.js" \
  "$OUT/tests/oa_wave3_app_backtest.test.js"
