#!/usr/bin/env bash
# Acceptance: direct-fetch flag passthrough into the lease lane env.
#
# Real cred-broker process + real cred-lease bootstrap/watcher on a 0600 unix
# admin socket. Contract under test:
#   * BRIDGE_CRED_DIRECT_FETCH=1 from the lease-host environment lands in the
#     0600 lane env file written at bootstrap;
#   * an explicit off is preserved (rollback), and an unrecognized value fails
#     closed (exit 2) before any env file is written;
#   * the flag survives the watcher's renewal rewrite of the same file.
#
# Only a synthetic upstream token and a loopback broker are used. No production
# credential, token or key is read.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"
T=$(mktemp -d /tmp/kaggle-passthrough-r2.XXXXXX)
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

write_spec() { # $1=file $2=lease $3=lane
  cat > "$1" <<JSON
{
  "trace": "tr-kaggle-passthrough",
  "lane": "$3",
  "backend": "kaggle-smoke",
  "lease": "$2",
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
  chmod 600 "$1"
}

env_val() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -1; }

# 1+2: one-shot bootstrap carries on/off verbatim (normalized) into lane.env.
write_spec "$T/lease-bootstrap.json" lease-bootstrap lane-bootstrap
for CASE in on off; do
  ENV_OUT="$T/bootstrap-$CASE.env"
  BRIDGE_CRED_LEASE_BOOTSTRAP=on BRIDGE_CRED_ADMIN_SOCKET="$T/admin.sock" \
    BRIDGE_CRED_DIRECT_FETCH="$CASE" \
    "$T/cred-lease" bootstrap -spec "$T/lease-bootstrap.json" \
      -broker-url "http://127.0.0.1:$DP" -env-out "$ENV_OUT" \
      >"$T/bootstrap-$CASE.out" 2>"$T/bootstrap-$CASE.err"
  WANT=1; [ "$CASE" = off ] && WANT=0
  GOT=$(env_val "$ENV_OUT" BRIDGE_CRED_DIRECT_FETCH)
  [ "$GOT" = "$WANT" ] || { echo "BOOTSTRAP-$CASE: BRIDGE_CRED_DIRECT_FETCH=$GOT want $WANT"; exit 3; }
  echo "smoke bootstrap $CASE: BRIDGE_CRED_DIRECT_FETCH=$GOT"
done

# 3: an unrecognized value is refused before the socket or env file is touched.
ENV_BAD="$T/bootstrap-bad.env"
set +e
BRIDGE_CRED_LEASE_BOOTSTRAP=on BRIDGE_CRED_ADMIN_SOCKET="$T/admin.sock" \
  BRIDGE_CRED_DIRECT_FETCH=maybe \
  "$T/cred-lease" bootstrap -spec "$T/lease-bootstrap.json" \
    -broker-url "http://127.0.0.1:$DP" -env-out "$ENV_BAD" \
    >"$T/bootstrap-bad.out" 2>"$T/bootstrap-bad.err"
RC=$?
set -e
[ "$RC" = 2 ] || { echo "INVALID-FLAG rc=$RC want 2"; tail -3 "$T/bootstrap-bad.err"; exit 4; }
[ ! -e "$ENV_BAD" ] || { echo "INVALID-FLAG wrote env file"; exit 5; }
grep -q BRIDGE_CRED_DIRECT_FETCH "$T/bootstrap-bad.err" || { echo "INVALID-FLAG error does not name the flag"; exit 6; }
echo "smoke invalid flag: rc=$RC, no env file"

# 4: the watcher keeps the flag across its renewal rewrite.
write_spec "$T/lease-watch.json" lease-watch lane-watch
ENV_WATCH="$T/lane-watch.env"
BRIDGE_CRED_LEASE_BOOTSTRAP=on BRIDGE_CRED_ADMIN_SOCKET="$T/admin.sock" \
  BRIDGE_CRED_DIRECT_FETCH=on \
  "$T/cred-lease" watch -spec "$T/lease-watch.json" \
    -broker-url "http://127.0.0.1:$DP" -env-out "$ENV_WATCH" \
    >"$T/watch.out" 2>"$T/watch.err" &
WATCH_PID=$!
for _ in $(seq 1 200); do
  [ -s "$ENV_WATCH" ] && break
  kill -0 "$WATCH_PID" 2>/dev/null || { echo "WATCHER-EXITED-EARLY"; tail -5 "$T/watch.err"; exit 7; }
  sleep 0.05
done
[ -s "$ENV_WATCH" ] || { echo "NO-ENV-FILE"; exit 8; }
E0=$(env_val "$ENV_WATCH" BRIDGE_CRED_EXPIRES)
D0=$(env_val "$ENV_WATCH" BRIDGE_CRED_DIRECT_FETCH)
[ "$D0" = 1 ] || { echo "WATCH-BOOTSTRAP: BRIDGE_CRED_DIRECT_FETCH=$D0 want 1"; exit 9; }
E1="$E0"
for _ in $(seq 1 140); do
  E1=$(env_val "$ENV_WATCH" BRIDGE_CRED_EXPIRES)
  [ "$E1" != "$E0" ] && break
  kill -0 "$WATCH_PID" 2>/dev/null || { echo "WATCHER-DIED-BEFORE-RENEW"; tail -5 "$T/watch.err"; exit 10; }
  sleep 0.5
done
[ "$E1" != "$E0" ] || { echo "NO-RENEW-REWRITE after wait: expires=$E1"; tail -5 "$T/watch.err"; exit 11; }
D1=$(env_val "$ENV_WATCH" BRIDGE_CRED_DIRECT_FETCH)
[ "$D1" = 1 ] || { echo "WATCH-RENEW: BRIDGE_CRED_DIRECT_FETCH=$D1 want 1"; exit 12; }
echo "smoke watch renew: expires moved, BRIDGE_CRED_DIRECT_FETCH=$D1"

kill -TERM "$WATCH_PID" 2>/dev/null || true
wait "$WATCH_PID" 2>/dev/null || true
WATCH_PID=""
echo "SMOKE_RC=0"
