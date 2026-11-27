#!/usr/bin/env bash
# Compile the Wave 2 P10 cron modules + backtest to a temp dir and run with Node.
# The repo root package.json is CommonJS, so Node's native .ts stripping would
# load the sources as CJS; tsc rewrites the .ts imports to .js for the temp copy.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-wave2-p10-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/cron/schedules.ts \
  src/cron/wake.ts \
  worker/src/schedules.ts \
  src/ui/CronPanel.tsx \
  src/agent/queues.ts \
  tests/oa_wave2_p10_backtest.test.ts \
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
  --lib ES2022,DOM

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_wave2_p10_backtest.test.js"