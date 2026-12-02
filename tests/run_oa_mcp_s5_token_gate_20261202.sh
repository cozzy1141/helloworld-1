#!/usr/bin/env bash
# Compile the MCP gateway + client + OA-MCP S5 (=A) attach-gate regression and
# run it with Node. Same harness shape as tests/run_oa_mcp_auth_b_20261201.sh
# (the repo root package.json is CJS, so tsc emits the ESM test copy).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT:-/tmp/oa-mcp-s5-build}"
TSC="${TSC:-./node_modules/.bin/tsc}"

rm -rf "$OUT"
mkdir -p "$OUT"

"$TSC" \
  src/mcp/client.ts \
  worker/src/mcp.ts \
  worker/src/allowlist.ts \
  worker/src/ratelimit.ts \
  tests/oa_mcp_s5_token_gate_20261202.test.ts \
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

node --test "$OUT/tests/oa_mcp_s5_token_gate_20261202.test.js"
