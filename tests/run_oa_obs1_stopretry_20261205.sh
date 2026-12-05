#!/usr/bin/env bash
# OBS-1 Stop/Retry (3432): compile src + the regression test to a temp dir and
# run it with Node. Same harness shape as run_oa_wave3_app_backtest.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-stopretry-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
  tests/oa_obs1_stopretry_20261205.test.tsx \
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

node --test "$OUT/tests/oa_obs1_stopretry_20261205.test.js"
