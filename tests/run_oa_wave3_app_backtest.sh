#!/usr/bin/env bash
# Compile the whole src tree + the Wave 3 App-shell test to a temp dir and run
# it with Node. Mirrors the Wave 1D harness: tsc rewrites .ts import extensions,
# we drop a {"type":"module"} package.json next to the output, and node_modules
# is symlinked from the repo (never the other way round).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-w3-app-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

mapfile -t SRC < <(find src -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.d.ts' \) | sort)

"$TSC" \
  "${SRC[@]}" \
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

node --test "$OUT/tests/oa_wave3_app_backtest.test.js"