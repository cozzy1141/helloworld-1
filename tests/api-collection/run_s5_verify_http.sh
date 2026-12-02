#!/usr/bin/env bash
# One-command V5 rerun: build a minimal real Worker entry around the tested
# withMcpProxy/handleMcpProxy, start `wrangler dev --local`, drive it with the
# API Testing MCP, then stop the service and prove the port is closed.
#
# Usage:  bash tests/api-collection/run_s5_verify_http.sh
# Env:    PORT(default 8801)  ATM_ENTRY  KEEP=1 (leave server running)
#
# Requires @cocaxcode/api-testing-mcp installed somewhere; set ATM_ENTRY to its
# dist/index.js. Example install:
#   npm install --prefix /tmp/s5v-mcp @cocaxcode/api-testing-mcp
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO="$(pwd)"
PORT="${PORT:-8801}"
ATM_ENTRY="${ATM_ENTRY:-/tmp/s5v-mcp/node_modules/@cocaxcode/api-testing-mcp/dist/index.js}"
WORK=/tmp/s5v-worker-$PORT
BASE="http://127.0.0.1:$PORT"
GATEWAY_PLACEHOLDER="S5V-SYNTHETIC-BROWSER-TOKEN-PLACEHOLDER"
UPSTREAM_PLACEHOLDER="S5-VERIFY-UPSTREAM-PLACEHOLDER"
MCP_SERVERS="{\"filesystem\":{\"url\":\"https://httpbin.org/headers\",\"headers\":{\"authorization\":\"Bearer $UPSTREAM_PLACEHOLDER\",\"x-tenant\":\"s5verify\"}},\"weather\":\"https://httpbin.org/headers\"}"

[ -f "$ATM_ENTRY" ] || { echo "ATM_ENTRY missing: $ATM_ENTRY (npm install --prefix /tmp/s5v-mcp @cocaxcode/api-testing-mcp)"; exit 2; }
[ -x node_modules/.bin/tsc ] || { echo "run from the repo with node_modules installed"; exit 2; }
ss -ltn 2>/dev/null | grep -q ":$PORT " && { echo "port $PORT already in use"; exit 3; }

echo "[1/4] compile Worker + minimal entry"
rm -rf "$WORK"; mkdir -p "$WORK"
./node_modules/.bin/tsc worker/src/mcp.ts worker/src/allowlist.ts worker/src/ratelimit.ts worker/src/d1log.ts worker/src/mcp-entry.ts \
  --outDir "$WORK" --rootDir . --target ES2022 --module ESNext --moduleResolution Bundler \
  --strict --skipLibCheck --rewriteRelativeImportExtensions --types node --lib ES2022,DOM
cat > "$WORK/entry.js" <<'EOF'
import { withMcpProxy } from './worker/src/mcp-entry.js';
export default { fetch: withMcpProxy(async () => new Response('{"base":true}', { status: 404, headers: { 'content-type': 'application/json' } })) };
EOF
cat > "$WORK/wrangler.toml" <<'EOF'
name = "s5v-verify"
main = "entry.js"
compatibility_date = "2025-06-01"
EOF

echo "[2/4] start wrangler dev --local :$PORT"
setsid bash -c "cd '$WORK' && exec env WRANGLER_SEND_METRICS=false CI=1 node '$REPO/node_modules/wrangler/bin/wrangler.js' dev --local --ip 127.0.0.1 --port $PORT --config wrangler.toml --var 'MCP_SERVERS:$MCP_SERVERS' --var 'MCP_GATEWAY_TOKEN:$GATEWAY_PLACEHOLDER' --log-level warn" \
  > "/tmp/s5v-wrangler-$PORT.log" 2>&1 &
SRV_PID=$!
cleanup() {
  echo "[4/4] stop service and prove port closed"
  kill -TERM -"$SRV_PID" 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! ss -ltn 2>/dev/null | grep -q ":$PORT "; then break; fi
    sleep 0.5
  done
  if ss -ltn 2>/dev/null | grep -q ":$PORT "; then echo "WARN: port $PORT still open"; else echo "port $PORT closed"; fi
}
[ "${KEEP:-0}" = "1" ] && cleanup() { echo "KEEP=1: leaving server pid $SRV_PID"; }
trap cleanup EXIT

ready=0
for i in $(seq 1 45); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$BASE/api/mcp/weather" 2>/dev/null || true)
  if [ -n "$code" ] && [ "$code" != "000" ]; then echo "ready after ${i}s (weather=$code)"; ready=1; break; fi
  sleep 1
done
[ "$ready" = 1 ] || { echo "server did not become ready"; tail -25 "/tmp/s5v-wrangler-$PORT.log"; exit 4; }

echo "[3/4] drive with @cocaxcode/api-testing-mcp"
mkdir -p "/tmp/s5v-home-$PORT"
HOME="/tmp/s5v-home-$PORT" TARGET_BASE="$BASE" ATM_ENTRY="$ATM_ENTRY" REPO_ROOT="$REPO" \
  node tests/api-collection/s5-verify-mcp-driver.mjs
