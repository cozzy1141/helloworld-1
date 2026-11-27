#!/usr/bin/env bash
# Compile the Wave 2 P4 budget/loop modules + backtest to a temp dir and run
# them with Node. The repo root package.json is CommonJS, so Node's native .ts
# stripping would load the sources as CJS; tsc (>= 5.7) rewrites the .ts import
# extensions to .js for the test copy.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-wave2-p4-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/execution/budget.ts \
  src/tools/lintTest.ts \
  src/agent/loop.ts \
  src/agent/agent.ts \
  src/agent/queues.ts \
  tests/oa_wave2_p4_backtest.test.ts \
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

node --test "$OUT/tests/oa_wave2_p4_backtest.test.js"