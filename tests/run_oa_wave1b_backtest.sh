#!/usr/bin/env bash
# Compile the Wave 1B modules + backtest to a temp dir and run them with Node.
# The repo root package.json is CommonJS, so Node's native .ts stripping would
# load the sources as CJS; tsc rewrites the .ts imports to .js for the test copy.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-wave1b-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/agent/task.ts \
  src/agent/taskStore.ts \
  src/tools/taskTools.ts \
  src/vfs/vfs.ts \
  src/vfs/opfs.ts \
  src/vfs/sync.ts \
  src/vfs/adapters.ts \
  tests/oa_wave1b_backtest.test.ts \
  --outDir "$OUT" \
  --rootDir . \
  --target ES2022 \
  --module ESNext \
  --moduleResolution Bundler \
  --strict \
  --skipLibCheck \
  --rewriteRelativeImportExtensions \
  --types node \
  --lib ES2022,DOM

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_wave1b_backtest.test.js"