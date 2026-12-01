#!/usr/bin/env bash
# Focused re-run of the V12b scenario to capture geometric/occlusion proof.
set -uo pipefail
export PATH="/tools/node/bin:$PATH"
PORT="$1"; LABEL="$2"; OUT="$3"
S="vault-verify"
B() { agent-browser --session "$S" "$@"; }
SCRIPTS="$(cd "$(dirname "$0")" && pwd)/scripts"
URL="http://127.0.0.1:$PORT/index.html"
mkdir -p "$OUT"
B open "$URL" >> "$OUT/geom-trace.txt" 2>&1
B wait --load domcontentloaded >> "$OUT/geom-trace.txt" 2>&1
B eval --stdin < "$SCRIPTS/01_clean.js" >> "$OUT/geom-trace.txt" 2>&1
B reload >> "$OUT/geom-trace.txt" 2>&1; sleep 2
B click '[data-testid="right-toggle"]' >> "$OUT/geom-trace.txt" 2>&1
B wait '[data-testid="api-key"]' --timeout 15000 >> "$OUT/geom-trace.txt" 2>&1
B eval --stdin < "$SCRIPTS/02_quota_fill.js" > "$OUT/geom-01-quota.json" 2>&1
LONG="http://127.0.0.1:9/v1-verify-$(printf 'v%.0s' $(seq 1 2000))"
B fill '[data-testid="gateway-base"]' "$LONG" >> "$OUT/geom-trace.txt" 2>&1
sleep 1
B eval --stdin < "$SCRIPTS/05_notice_geometry.js" > "$OUT/geom-02-notice.json" 2>&1
B screenshot "$OUT/20-$LABEL-notice-geometry.png" --full >> "$OUT/geom-trace.txt" 2>&1
echo "geom done $LABEL"
