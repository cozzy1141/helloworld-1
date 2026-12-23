#!/usr/bin/env bash
# Smoke for relay-thin r2:
#   1. same-second relay-status content change is consumed by collect-dash
#      (no ErrConflict delay / stale agents)
#   2. an open low-watermark alert closes when its pool becomes unobserved
#      (closed: observation UNKNOWN, not recovered) and pool_relay_unobserved opens
#   3. restoring the pool closes pool_relay_unobserved
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/relay-thin-r2-smoke.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/state" "$TMP/home" "$TMP/provider-status"
BUILD_HOME="${HOME:-}"
export HOME="$TMP/home"
export BRIDGE_STATE_DIR="$TMP/state"
export BRIDGE_SUPPLY_STALE_HOLD_MS=120000
unset BRIDGE_DB_MODE || true

BIN="$TMP/bridge"
DB="$TMP/bridge.db"
BACKENDS="$TMP/backends.json"
LEASES="$TMP/leases.json"
COLAB="$TMP/colab-lease.json"
KAGGLE="$TMP/kaggle-lease.json"
MODELSCOPE="$TMP/modelscope-lease.json"
SESSIONS="$TMP/sessions.jsonl"
RELAY="$TMP/relay-status.json"

cat > "$BACKENDS" <<'JSON'
{"backends":[
  {"name":"colab-a","kind":"colab","session":true},
  {"name":"kaggle-a","kind":"kaggle","session":true},
  {"name":"local-a","local":true,"session":true}
]}
JSON
cat > "$LEASES" <<'JSON'
{"version":1,"leases":{"r1":{
  "key":"r1","agent":"pi","backend":"local-a","mode":"local","pid":123,
  "created_at":1700000000,"heartbeat_at":1700000005
}}}
JSON
cat > "$COLAB" <<'JSON'
{"version":1,"leases":[{
  "id":"cl1","backend":"colab-a","status":"active","role":"active",
  "started":1700000000,"updated":1700000005,"expires_at":1900003600
}]}
JSON
cat > "$KAGGLE" <<'JSON'
{"version":1,"leases":[{
  "id":"kg1","backend":"kaggle-a","status":"active","role":"active",
  "started":1700000000,"updated":1700000005,"expires_at":1900003600
}]}
JSON
printf '%s\n' '{"version":1,"leases":[]}' > "$MODELSCOPE"
: > "$SESSIONS"

echo "[smoke] build bridge"
(cd "$ROOT" && HOME="$BUILD_HOME" go build -o "$BIN" ./cmd/bridge)

NOW=$(date +%s)
write_relay() { # updated colab kaggle resident (colab<0 omits colab group)
  python3 - "$RELAY" "$1" "$2" "$3" "$4" <<'PY'
import json, sys
path, updated, colab, kaggle, resident = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
def names(prefix, n):
    return [f"{prefix}-{i}" for i in range(max(n, 0))]
def group(port, prefix, agents):
    return {"id": str(port), "enabled": True, "agents": max(agents, 0),
            "members": names(prefix, agents), "backends": [prefix], "updated": updated}
groups = []
if colab >= 0:
    groups.append(group(18881, "colab-a", colab))
groups.append(group(18882, "kaggle-a", kaggle))
groups.append(group(18883, "local-a", resident))
with open(path, "w") as f:
    json.dump({"version": 1, "updated": updated, "groups": groups}, f)
PY
}

collect() {
  "$BIN" db collect-dash -once -json -db "$DB" -backends "$BACKENDS" -leases "$LEASES" \
    -colab-lease "$COLAB" -kaggle-lease "$KAGGLE" -modelscope-lease "$MODELSCOPE" \
    -sessions "$SESSIONS" -relay-status "$RELAY" -provider-status-dir "$TMP/provider-status" > "$TMP/collect.json"
  local rc=$?
  echo "[smoke] collect-dash rc=$rc"
  return $rc
}

supply() {
  "$BIN" db supply -db "$DB" -json > "$1"
}

check() { # mode json [expected_agents]
  python3 - "$1" "$2" "${3:-}" "${4:-}" <<'PY'
import json, sqlite3, sys
mode, path, expected = sys.argv[1], sys.argv[2], sys.argv[3]
if mode == "supply":
    data = json.load(open(path))
    open_keys = {a["dedupe_key"] for a in data.get("open_alerts") or []}
    pools = {p["pool"]: p for p in data.get("pools") or []}
    if path.endswith("round2.json"):
        assert pools["colab"]["relay_agents"] == 1, pools["colab"]
        assert pools["colab"]["relay_observed"] is True, pools["colab"]
        assert "pool_agents_low:colab" in open_keys, open_keys
    elif path.endswith("round3.json"):
        assert pools["colab"]["relay_observed"] is False, pools["colab"]
        assert "pool_relay_unobserved:colab" in open_keys, open_keys
        for key in ("pool_agents_low:colab", "total_relay_agents_low:total", "active_agents_gap:colab"):
            assert key not in open_keys, (key, open_keys)
    elif path.endswith("round4.json"):
        assert pools["colab"]["relay_agents"] == 3, pools["colab"]
        assert pools["colab"]["relay_observed"] is True, pools["colab"]
        assert "pool_relay_unobserved:colab" not in open_keys, open_keys
        assert "pool_agents_low:colab" not in open_keys, open_keys
    else:
        raise SystemExit(f"unknown supply mode {path}")
elif mode == "closed":
    db = sqlite3.connect(sys.argv[3])
    rows = db.execute(
        "SELECT state, closed_at_ms FROM supply_alerts "
        "WHERE dedupe_key='pool_agents_low:colab' ORDER BY opened_at_ms DESC"
    ).fetchall()
    assert rows, "missing pool_agents_low:colab alert row"
    state, closed = rows[0]
    assert state == "closed", rows[0]
    assert closed > 0, rows[0]
    import glob
    events = glob.glob(sys.argv[4] + "/supply-watermark-alerts/*-milestone-*.json")
    matches = []
    for ev_path in events:
        ev = json.load(open(ev_path))
        if ev.get("marker") == "SUPPLY-pool_agents_low-colab-CLOSED":
            matches.append(ev)
    assert matches, ("missing close transition inbox event", events)
    assert "UNKNOWN (not recovered)" in matches[-1].get("summary", ""), matches[-1]
PY
}

echo "[smoke] round1 baseline (all pools observed, 3/3/3)"
write_relay "$NOW" 3 3 3
collect
supply "$TMP/round1.json"

echo "[smoke] round2 same-second content change (colab 3 -> 1 at same Updated=$NOW)"
write_relay "$NOW" 1 3 3
collect
supply "$TMP/round2.json"
check supply "$TMP/round2.json"

echo "[smoke] round3 colab pool omitted (unobserved)"
write_relay "$((NOW + 1))" -1 3 3
collect
supply "$TMP/round3.json"
check supply "$TMP/round3.json"
check closed x "$DB" "$TMP/state/lane-inbox"

echo "[smoke] round4 colab restored 3/3/3"
write_relay "$((NOW + 2))" 3 3 3
collect
supply "$TMP/round4.json"
check supply "$TMP/round4.json"

echo "SMOKE PASS relay-thin-r2-1218-20261223"
