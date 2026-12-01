#!/usr/bin/env bash
# Compile the MCP gateway + client + OA-MCP-AUTH-B regression and run it with Node.
# Same harness shape as tests/run_oa_wave2_p8_backtest.sh (root package.json is CJS).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-mcp-auth-b-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/mcp/client.ts \
  worker/src/mcp.ts \
  worker/src/allowlist.ts \
  worker/src/ratelimit.ts \
  tests/oa_mcp_auth_b_failopen_20261201.test.ts \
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

node --test "$OUT/tests/oa_mcp_auth_b_failopen_20261201.test.js"
