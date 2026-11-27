#!/usr/bin/env bash
# Compile the Wave 2 / Phase 8 (MCP) modules + backtest to a temp dir and run
# them with Node. The repo root package.json is CommonJS, so Node's native .ts
# stripping would load the sources as CJS; tsc rewrites the .ts imports to .js
# for the test copy (same harness as tests/run_oa_wave1b_backtest.sh).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-wave2-p8-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/mcp/client.ts \
  src/tools/mcpTools.ts \
  src/skills/loader.ts \
  src/providers/metering.ts \
  src/contracts/tool.ts \
  src/contracts/usage.ts \
  src/agent/agent.ts \
  src/agent/queues.ts \
  src/compaction/entries.ts \
  src/compaction/settings.ts \
  src/compaction/mask.ts \
  src/compaction/summarize.ts \
  src/compaction/shouldCompact.ts \
  worker/src/mcp.ts \
  worker/src/allowlist.ts \
  worker/src/ratelimit.ts \
  tests/oa_wave2_p8_backtest.test.ts \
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

node --test "$OUT/tests/oa_wave2_p8_backtest.test.js"