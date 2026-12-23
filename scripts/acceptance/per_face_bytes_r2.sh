#!/usr/bin/env bash
# Acceptance for per-face / per-pool relay wire byte settlement.
# Fails before the feature exists; each assertion names the observed value.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/per-face-bytes-r2.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
BIN="$TMP/bridge"
DB="$TMP/bridge.db"
STATUS="$TMP/relay-status.json"
NOW_MS=$(($(date +%s) * 1000))
NOW_S=$((NOW_MS / 1000))

(cd "$ROOT" && go build -o "$BIN" ./cmd/bridge)

cat >"$STATUS" <<EOF
{
  "version": 1,
  "pid": 4242,
  "updated": $NOW_S,
  "groups": [
    {
      "id": "9001", "enabled": true, "agents": 2,
      "members": ["colab-a"], "backends": ["colab-a"],
      "wire": {"mode": "zstd", "pool": "colab", "epoch": "4242-1",
        "control_in": 100, "control_out": 200,
        "tunnel_in": 300, "tunnel_out": 400,
        "payload_in": 500, "payload_out": 600}
    },
    {
      "id": "9002", "enabled": true, "agents": 1,
      "members": ["kaggle-a"], "backends": ["kaggle-a"],
      "wire": {"mode": "plain", "pool": "kaggle", "epoch": "4242-2",
        "control_in": 10, "control_out": 20,
        "tunnel_in": 30, "tunnel_out": 40,
        "payload_in": 50, "payload_out": 60}
    }
  ]
}
EOF

# Writer path: collect-dash observes relay-status and publishes the unified
# relay snapshot (owner or direct writer) which records the wire samples.
"$BIN" db collect-dash -once -db "$DB" -relay-status "$STATUS" \
  -backends "$TMP/absent-backends.json" -leases "$TMP/absent-leases.json" \
  -colab-lease "$TMP/absent-colab.json" -kaggle-lease "$TMP/absent-kaggle.json" \
  -modelscope-lease "$TMP/absent-modelscope.json" -sessions "$TMP/absent-sessions.jsonl" \
  >"$TMP/collect.out" 2>"$TMP/collect.err" || {
    echo "FAIL collect-dash rc=$? stderr=$(cat "$TMP/collect.err")"
    exit 1
  }

# Reader + reconcile: every stored face must match the live status file.
"$BIN" db relay-bytes -db "$DB" -relay-status "$STATUS" -reconcile -json >"$TMP/read.json"
python3 - "$TMP/read.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
def need(cond, msg):
    if not cond:
        print("FAIL", msg)
        sys.exit(1)
print("read:", json.dumps(r.get("reconcile", {}), sort_keys=True))
need(r.get("missing_db") is False, "missing_db must be false")
pools = {p["pool"]: p for p in r["pools"]}
need(pools["colab"]["faces"]["control_in"] == 100, "colab control_in")
need(pools["colab"]["faces"]["payload_out"] == 600, "colab payload_out")
need(pools["kaggle"]["faces"]["tunnel_out"] == 40, "kaggle tunnel_out")
need(r["reconcile"]["ok"] is True, "reconcile ok")
need(r["reconcile"]["match"] == 16, "16 matching faces")
need(r["reconcile"]["mismatch"] == 0, "no mismatch")
PY

# Owner path: the same settlement must survive the single-writer socket.
DB2="$TMP/owner.db"; SOCK="$TMP/owner.sock"
"$BIN" db serve -db "$DB2" -socket "$SOCK" >"$TMP/owner.out" 2>"$TMP/owner.err" &
OWNER_PID=$!
trap 'kill "$OWNER_PID" 2>/dev/null || true; rm -rf "$TMP"' EXIT
for _ in $(seq 1 50); do [ -S "$SOCK" ] && break; sleep 0.1; done
[ -S "$SOCK" ] || { echo "FAIL owner socket not ready: $(cat "$TMP/owner.err")"; exit 1; }
"$BIN" db collect-dash -once -db "$DB2" -socket "$SOCK" -relay-status "$STATUS" \
  -backends "$TMP/absent-backends.json" -leases "$TMP/absent-leases.json" \
  -colab-lease "$TMP/absent-colab.json" -kaggle-lease "$TMP/absent-kaggle.json" \
  -modelscope-lease "$TMP/absent-modelscope.json" -sessions "$TMP/absent-sessions.jsonl" \
  >"$TMP/collect-owner.out" 2>"$TMP/collect-owner.err" || {
    echo "FAIL owner collect-dash rc=$? stderr=$(cat "$TMP/collect-owner.err")"
    exit 1
  }
"$BIN" db relay-bytes -db "$DB2" -relay-status "$STATUS" -reconcile -json >"$TMP/read-owner.json"
python3 - "$TMP/read-owner.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
if r["reconcile"]["ok"] is not True or r["reconcile"]["match"] != 16:
    print("FAIL owner reconcile", json.dumps(r["reconcile"], sort_keys=True)); sys.exit(1)
PY
kill "$OWNER_PID" 2>/dev/null || true
wait "$OWNER_PID" 2>/dev/null || true

# Reconcile must fail closed on a lower counter and on unknown pool.
python3 - "$STATUS" "$TMP/relay-status-bad.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
s["groups"][0]["wire"]["control_in"] = 99          # lower than stored, same epoch
s["groups"].append({"id": "9003", "enabled": True, "agents": 1,
                    "members": ["mystery-a"], "backends": ["mystery-a"],
                    "wire": {"mode": "zstd", "epoch": "4242-3",
                             "control_in": 7, "control_out": 0,
                             "tunnel_in": 0, "tunnel_out": 0,
                             "payload_in": 0, "payload_out": 0}})
json.dump(s, open(sys.argv[2], "w"))
PY
set +e
"$BIN" db relay-bytes -db "$DB" -relay-status "$TMP/relay-status-bad.json" -reconcile -json >"$TMP/bad.json"
BAD_RC=$?
set -e
[ "$BAD_RC" -eq 1 ] || { echo "FAIL bad reconcile rc=$BAD_RC want 1"; exit 1; }
python3 - "$TMP/bad.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
print("bad:", json.dumps(r.get("reconcile", {}), sort_keys=True))
if r["reconcile"]["ok"] is not False: print("FAIL bad reconcile ok"); sys.exit(1)
if r["reconcile"]["mismatch"] < 1: print("FAIL mismatch not reported"); sys.exit(1)
if r["reconcile"]["unknown_pool"] < 8: print("FAIL unknown pool not reported"); sys.exit(1)
PY

# Missing DB is an explicit empty state, never a fabricated zero/PASS.
"$BIN" db relay-bytes -db "$TMP/does-not-exist.db" -json >"$TMP/missing.json"
python3 - "$TMP/missing.json" "$TMP/does-not-exist.db" <<'PY'
import json, os, sys
r = json.load(open(sys.argv[1]))
if r.get("missing_db") is not True: print("FAIL missing_db"); sys.exit(1)
if os.path.exists(sys.argv[2]): print("FAIL missing DB was created"); sys.exit(1)
PY

echo "PASS per-face/per-pool bytes acceptance"
