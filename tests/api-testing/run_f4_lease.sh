#!/usr/bin/env bash
# OA-MCP S5=A · F4 — drive the gateway over real HTTP with
# `@cocaxcode/api-testing-mcp` (stdio, single instance per run).
#
# Requires (lease-only, not repo dependencies):
#   API_TESTING_MCP=/path/to/node_modules/@cocaxcode/api-testing-mcp/dist/index.js
#     e.g. `npm i --prefix /tmp/f4 @cocaxcode/api-testing-mcp@0.14.3`
#   OA_GATEWAY_TOKEN=<lease throwaway token>   (never a real secret)
#
# Usage: bash tests/api-testing/run_f4_lease.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${API_TESTING_MCP:?set API_TESTING_MCP to the api-testing-mcp dist entry}"
: "${OA_GATEWAY_TOKEN:?set OA_GATEWAY_TOKEN to a lease throwaway token}"

OUT="${OUT:-/tmp/oa-s5-f4}"
STUB_PORT="${STUB_PORT:-9911}"
GW_PORT="${GW_PORT:-9912}"
PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT

rm -rf "$OUT"
mkdir -p "$OUT"

./node_modules/.bin/tsc worker/src/mcp.ts worker/src/allowlist.ts worker/src/ratelimit.ts \
  --outDir "$OUT" --rootDir . --target ES2022 --module ESNext --moduleResolution Bundler \
  --strict --skipLibCheck --rewriteRelativeImportExtensions --types node --lib ES2022,DOM
printf '{"type":"module"}\n' > "$OUT/package.json"

node tests/api-testing/upstream-stub.mjs "$STUB_PORT" > "$OUT/upstream.log" 2>&1 &
PIDS+=($!)
# `127.0.0.1.nip.io` keeps the fixture on loopback while passing the gateway's
# SSRF literal-IP block, so the production code path (not a bypass) is exercised.
OA_MCP_MODULE="$OUT/worker/src/mcp.js" \
  MCP_GATEWAY_TOKEN="$OA_GATEWAY_TOKEN" \
  OA_UPSTREAM="http://127.0.0.1.nip.io:$STUB_PORT/mcp" \
  OA_PLAIN_UPSTREAM="http://127.0.0.1.nip.io:$STUB_PORT/plain" \
  node tests/api-testing/gateway-host.mjs "$GW_PORT" > "$OUT/gateway.log" 2>&1 &
PIDS+=($!)

for _ in $(seq 1 40); do
  curl -sf -o /dev/null "http://127.0.0.1:$GW_PORT/api/mcp/_servers" && break
  sleep 0.25
done

API_TESTING_MCP_BIN="$API_TESTING_MCP" \
  API_TESTING_DIR="$OUT/api-testing" \
  F4_EXPORT_DIR="$OUT/export" \
  node tests/api-testing/f4-driver.mjs "http://127.0.0.1:$GW_PORT" | tee "$OUT/f4-driver.json"
