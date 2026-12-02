#!/usr/bin/env bash
# OA-P0-57A host-bridge backtest: compile the bridge, its app wiring and the
# test to a temp dir, then run with Node's built-in test runner. Mirrors the
# other OA backtests (tsc rewrites .ts import extensions; no package.json edit).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-host-bridge-57a-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/execution/host-bridge.ts \
  src/app/host-health.ts \
  tests/oa_host_bridge_57a.test.ts \
  --outDir "$OUT" \
  --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM,DOM.Iterable

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_host_bridge_57a.test.js"
