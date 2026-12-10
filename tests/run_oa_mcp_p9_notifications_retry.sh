#!/usr/bin/env bash
# Wave 2 P9: compile + run browser notification/retry/session backtest with Node's test runner.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-mcp-p9-notifications-retry-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/mcp/client.ts \
  src/mcp/serverConfig.ts \
  src/tools/mcpTools.ts \
  src/tools/mcpResources.ts \
  src/app/mcp-registry.ts \
  src/contracts/tool.ts \
  src/contracts/usage.ts \
  src/skills/loader.ts \
  src/providers/metering.ts \
  tests/oa_mcp_p9_notifications_retry.test.ts \
  --outDir "$OUT" --rootDir . \
  --target ES2022 --module ESNext --moduleResolution Bundler \
  --strict --skipLibCheck --rewriteRelativeImportExtensions \
  --types node --lib ES2022,DOM

printf '{"type":"module"}\n' > "$OUT/package.json"
ln -sfn "$(pwd)/node_modules" "$OUT/node_modules"

node --test "$OUT/tests/oa_mcp_p9_notifications_retry.test.js"
