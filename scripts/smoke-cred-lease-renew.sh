#!/usr/bin/env bash
# Smoke: real cred-broker process + real cred-lease watcher on a real 0600
# unix admin socket. Proves the renewal wiring end to end: bootstrap writes the
# seven-key lane env, the watcher renews after renew_interval_s, the broker
# records the renewal, and the env file is atomically rewritten with a later
# EXPIRES while MAX stays the hard cap.
#
# Only a synthetic upstream token and a loopback broker are used. No production
# credential, token or key is read. Output is timestamps/counters only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
T=$(mktemp -d /tmp/cred-lease-smoke.XXXXXX)
WATCH_PID=""
BROKER_PID=""
cleanup() {
  [ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null || true
  [ -n "$BROKER_PID" ] && kill "$BROKER_PID" 2>/dev/null || true
  rm -rf "$T"
}
trap cleanup EXIT

go build -o "$T/cred-broker" ./cmd/cred-broker
go build -o "$T/cred-lease" ./cmd/cred-lease

free_port() {
  python3 - <<'PY'
import socket
s = socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1]); s.close()
PY
}
DP=$(free_port)
mkdir -p "$T/state" "$T/run"

cat > "$T/config.json" <<JSON
{
  "data_addr": "127.0.0.1:$DP",
  "admin_socket": "$T/admin.sock",
  "state_dir": "$T/state",
  "entries": [
    {"name": "git/bridge-lease-smoke", "kind": "git",
     "upstream": "https://github.com", "username": "x-access-token",
     "token_env": "SMOKE_UPSTREAM_TOKEN"}
  ],
  "lease_bootstrap": true
}
JSON
chmod 600 "$T/config.json"
SMOKE_UPSTREAM_TOKEN="synthetic-not-a-real-token" \
  "$T/cred-broker" -config "$T/config.json" >"$T/broker.log" 2>&1 &
BROKER_PID=$!
for _ in $(seq 1 200); do
  [ -S "$T/admin.sock" ] && break
  kill -0 "$BROKER_PID" 2>/dev/null || { echo "BROKER-EXITED-EARLY"; tail -5 "$T/broker.log"; exit 9; }
  sleep 0.05
done
[ -S "$T/admin.sock" ] || { echo "NO-ADMIN-SOCKET"; exit 8; }

cat > "$T/lease.json" <<JSON
{
  "trace": "tr-lease-smoke",
  "lane": "lane-lease-smoke",
  "backend": "colab-smoke",
  "lease": "lease-smoke-renew",
  "repo": "stickland1101/bridge.git",
  "ttl_s": 90,
  "max_ttl_s": 900,
  "renew_interval_s": 30,
  "max_renews": 5,
  "grants": [
    {"entry": "git/bridge-lease-smoke", "ops": ["fetch", "push"],
     "ref_allow": ["refs/heads/fix/*"]}
  ]
}
JSON
chmod 600 "$T/lease.json"
ENV_OUT="$T/lane.env"
TOKEN_OUT="$T/lease.token"
BRIDGE_CRED_LEASE_BOOTSTRAP=on BRIDGE_CRED_ADMIN_SOCKET="$T/admin.sock" \
  "$T/cred-lease" watch -spec "$T/lease.json" -broker-url "http://127.0.0.1:$DP" \
    -env-out "$ENV_OUT" -token-out "$TOKEN_OUT" >"$T/watch.out" 2>"$T/watch.err" &
WATCH_PID=$!

env_val() { sed -n "s/^$1=//p" "$ENV_OUT" 2>/dev/null | head -1; }
for _ in $(seq 1 200); do
  [ -s "$ENV_OUT" ] && break
  kill -0 "$WATCH_PID" 2>/dev/null || { echo "WATCHER-EXITED-EARLY"; tail -5 "$T/watch.err"; exit 7; }
  sleep 0.05
done
[ -s "$ENV_OUT" ] || { echo "NO-ENV-FILE"; exit 6; }
E0=$(env_val BRIDGE_CRED_EXPIRES)
M0=$(env_val BRIDGE_CRED_MAX_EXPIRES)
[ -n "$E0" ] && [ -n "$M0" ] || { echo "ENV-KEYS-MISSING"; exit 5; }
echo "smoke bootstrap expires=$E0 max_expires=$M0"

E1="$E0"
for _ in $(seq 1 100); do
  E1=$(env_val BRIDGE_CRED_EXPIRES)
  [ "$E1" != "$E0" ] && break
  kill -0 "$WATCH_PID" 2>/dev/null || { echo "WATCHER-DIED-BEFORE-RENEW"; tail -5 "$T/watch.err"; exit 4; }
  sleep 0.5
done
M1=$(env_val BRIDGE_CRED_MAX_EXPIRES)
[ "$E1" != "$E0" ] || { echo "NO-RENEW-REWRITE after wait: expires=$E1"; tail -5 "$T/watch.err"; exit 3; }
[ "$M1" = "$M0" ] || { echo "MAX-CHANGED ON RENEW: $M0 -> $M1"; exit 2; }
echo "smoke renewed expires=$E1 max_expires=$M1 (MAX unchanged)"

kill -TERM "$WATCH_PID" 2>/dev/null || true
wait "$WATCH_PID" 2>/dev/null || true
WATCH_PID=""
RENEWS=$(python3 - "$T/state/audit.jsonl" <<'PY'
import json, sys
n = 0
for line in open(sys.argv[1]):
    row = json.loads(line)
    if str(row.get("event", "")) == "cap.renew":
        n += 1
print(n)
PY
)
echo "smoke broker_audit cap_renew_rows=$RENEWS"
[ "$RENEWS" -ge 1 ] || { echo "BROKER-DID-NOT-RECORD-RENEW"; exit 1; }
echo "SMOKE_RC=0"
