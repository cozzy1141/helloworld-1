#!/usr/bin/env bash
# Local miniflare evidence for the D1 log fix (audit 1834 F2/F3/F4).
#
# `wrangler dev --local` **is** miniflare (workerd + local D1), so this is the
# "miniflare 实测" the report cites. It boots the code-proxy source seam with a
# real local `logs` table, fires a burst from one client IP (40-token bucket, so
# the tail is throttled) plus one 400-target request, then reads the rows back out
# of D1 with `wrangler d1 execute --local`.
#
# Red/green: point `--src` at a checkout of `main@9ec43933` (no 429/400 rows) vs
# the fixed tree (rows present, client_hash populated). No Cloudflare account, no
# production D1, no secrets. CANNOT-TELL: `cf-connecting-ip` here is a header this
# script sets — miniflare has no edge, so dev attribution is forgeable by design.
#
# Usage: bash tests/run_oa_d1_log_evidence_20261202.sh [--src DIR] [--label NAME] [--burst N] [--no-schema]
set -uo pipefail
cd "$(dirname "$0")/.."

REPO="$(pwd)"
SRC="$REPO/worker/src"
LABEL="green"
BURST=60
PORT="${PORT:-8788}"
CLIENT_IP="203.0.113.9"
SESSION_LABEL="sess-evidence-1"
APPLY_SCHEMA=1

while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    --burst) BURST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --no-schema) APPLY_SCHEMA=0; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

WRANGLER="./node_modules/.bin/wrangler"
WORK="$(mktemp -d /tmp/oa-d1log-wrangler-XXXXXX)"
BUNDLE="$WORK/worker.mjs"

# Bundle the source seam (the deployed amalgam src/index.js does not route /api/code).
cat > "$WORK/entry.ts" <<'EOF'
import { routeCodeProxy } from "__SRC__/proxy.ts";

export default {
  // A real entry hands the handler `ctx.waitUntil`; the F4 warning depends on it.
  async fetch(request, env, ctx) {
    const response = await routeCodeProxy(request, env, {
      waitUntil: (task) => ctx.waitUntil(task),
    });
    return response ?? new Response("not mounted", { status: 404 });
  },
};
EOF
# Quoted heredoc (T3): the comment backticks above must not be command-substituted.
# The source seam is injected explicitly instead.
sed -i "s#__SRC__#${SRC}#g" "$WORK/entry.ts"
if grep -q '__SRC__' "$WORK/entry.ts"; then
  echo "entry.ts source substitution failed (--src: $SRC)" >&2
  exit 3
fi

./node_modules/.bin/esbuild "$WORK/entry.ts" --bundle --format=esm --platform=neutral \
  --target=es2022 --outfile="$BUNDLE" --log-level=warning || exit 3

cat > "$WORK/wrangler.jsonc" <<EOF
{
  "name": "oa-d1-log-evidence",
  "main": "$BUNDLE",
  "compatibility_date": "2025-06-01",
  "d1_databases": [
    { "binding": "DB", "database_name": "oa-d1-log-evidence", "database_id": "00000000-0000-0000-0000-000000000000" }
  ]
}
EOF

cd "$WORK"
export WRANGLER_SEND_METRICS=false
"$REPO/$WRANGLER" d1 execute DB --local --config "$WORK/wrangler.jsonc" \
  --file "$REPO/schema.sql" -y > "$WORK/d1-init.log" 2>&1
echo "d1 init rc=$? (schema applied: $APPLY_SCHEMA)"
if [ "$APPLY_SCHEMA" -eq 0 ]; then
  # F4 evidence: with the table gone, the writer must warn instead of vanishing.
  "$REPO/$WRANGLER" d1 execute DB --local --config "$WORK/wrangler.jsonc" \
    --command "DROP TABLE IF EXISTS logs" -y > "$WORK/d1-drop.log" 2>&1
  echo "d1 drop logs rc=$?"
fi

"$REPO/$WRANGLER" dev --local --port "$PORT" --ip 127.0.0.1 --config "$WORK/wrangler.jsonc" \
  > "$WORK/dev.log" 2>&1 &
DEV_PID=$!
cleanup() { kill "$DEV_PID" 2>/dev/null; wait "$DEV_PID" 2>/dev/null; }
trap cleanup EXIT

# Wait for the dev server (workerd boot can take a few seconds).
READY=0
for _ in $(seq 1 60); do
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/api/code/_allowlist"; then READY=1; break; fi
  sleep 0.5
done
if [ "$READY" -ne 1 ]; then
  echo "dev server did not come up; log tail:" >&2
  tail -20 "$WORK/dev.log" >&2
  exit 4
fi

OK=0; THROTTLED=0; BADTARGET=""; OTHER=0
# Parallel burst: the bucket refills at 10 tok/s, so a sequential loop can outrun it.
CODES="$WORK/codes.txt"
seq 1 "$BURST" | xargs -P 12 -I{} curl -s -o /dev/null -w '%{http_code}\n' \
  -H "cf-connecting-ip: $CLIENT_IP" -H "x-oa-session: $SESSION_LABEL" \
  "http://127.0.0.1:$PORT/api/code?url=https%3A%2F%2Fregistry.npmjs.org%2F-%2Fping%3Fi%3D{}" > "$CODES"

while read -r code; do
  case "$code" in
    200|304|404|502) OK=$((OK+1)) ;;
    429) THROTTLED=$((THROTTLED+1)) ;;
    *) OTHER=$((OTHER+1)) ;;
  esac
done < "$CODES"

BADTARGET=$(curl -s -o /dev/null -w '%{http_code}' \
  -H "cf-connecting-ip: $CLIENT_IP" -H "x-oa-session: $SESSION_LABEL" \
  "http://127.0.0.1:$PORT/api/code?url=http%3A%2F%2Fplain-http.example%2Fx")

# F5/F6 dev caveat, shown rather than asserted: miniflare has no edge, so the header
# is ours — two forged values produce two different client_hash values.
if [ "$APPLY_SCHEMA" -eq 1 ]; then
  for forged in 198.51.100.1 198.51.100.2; do
    curl -s -o /dev/null -H "cf-connecting-ip: $forged" \
      "http://127.0.0.1:$PORT/api/code?url=https%3A%2F%2Fregistry.npmjs.org%2F-%2Fping%3Fforge%3D$forged"
  done
fi

sleep 1.5

Q() { "$REPO/$WRANGLER" d1 execute DB --local --config "$WORK/wrangler.jsonc" --command "$1" --json 2>/dev/null; }

TOTAL=$(Q "SELECT COUNT(*) AS n FROM logs" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].results[0].n)}catch{console.log("ERR")}})')
R429=$(Q "SELECT COUNT(*) AS n FROM logs WHERE status = 429" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].results[0].n)}catch{console.log("ERR")}})')
R400=$(Q "SELECT COUNT(*) AS n FROM logs WHERE status = 400" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].results[0].n)}catch{console.log("ERR")}})')
RCH=$(Q "SELECT COUNT(*) AS n FROM logs WHERE client_hash IS NOT NULL AND client_hash <> ''" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].results[0].n)}catch{console.log("ERR")}})')
RUNULL=$(Q "SELECT COUNT(*) AS n FROM logs WHERE client_hash IS NULL" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].results[0].n)}catch{console.log("ERR")}})')
PLAINTEXT=$(Q "SELECT COUNT(*) AS n FROM logs WHERE attrs LIKE '%$CLIENT_IP%' OR msg LIKE '%$CLIENT_IP%'" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].results[0].n)}catch{console.log("ERR")}})')
DISTINCT_HASH=$(Q "SELECT COUNT(DISTINCT client_hash) AS n FROM logs WHERE client_hash IS NOT NULL" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)[0].results[0].n)}catch{console.log("ERR")}})')
SAMPLE=$(Q "SELECT status, kind, client_hash, substr(attrs,1,120) AS attrs FROM logs ORDER BY id DESC LIMIT 3" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.stringify(JSON.parse(s)[0].results))}catch{console.log("ERR")}})')
WARNS=$(grep -c 'D1_LOG_FAILED' "$WORK/dev.log" 2>/dev/null || true)
WARNS=${WARNS:-0}

cat <<EOF
{
  "label": "$LABEL",
  "src": "$SRC",
  "runtime": "wrangler dev --local (= miniflare/workerd + local D1)",
  "burst": $BURST,
  "client_ip_header": "$CLIENT_IP",
  "responses": { "ok": $OK, "throttled_429": $THROTTLED, "bad_target_400": "$BADTARGET", "other": $OTHER },
  "d1": {
    "rows_total": "$TOTAL",
    "rows_429": "$R429",
    "rows_400": "$R400",
    "rows_with_client_hash": "$RCH",
    "rows_with_null_client_hash": "$RUNULL",
    "rows_containing_plaintext_ip": "$PLAINTEXT",
    "distinct_client_hash": "$DISTINCT_HASH",
    "schema_applied": "$APPLY_SCHEMA"
  },
  "d1_log_failed_warns_in_dev_log": "$WARNS",
  "sample": $SAMPLE
}
EOF

# The D1 warnings themselves are the F4 evidence.
echo "--- dev.log D1 warnings ---" >&2
grep -o '{"pi_log".*D1_LOG[A-Z_]*[^}]*}' "$WORK/dev.log" | head -3 >&2 || true

# T2: the default burst must actually exercise the 429 branch. A silent "0 throttled"
# run would make the F2 evidence vacuous, so fail loudly instead of printing a green JSON.
if [ "$THROTTLED" -lt 1 ]; then
  echo "FAIL: default burst produced no 429 (burst=$BURST, throttled_429=$THROTTLED) — 429 branch not exercised" >&2
  exit 5
fi

if [ "${KEEP_WORK:-0}" = "1" ]; then echo "work dir: $WORK" >&2; else rm -rf "$WORK"; fi
