#!/usr/bin/env bash
# Cold-start supply smoke: real CLI write, then a backdated ledger proves the
# read side reports stale as UNKNOWN, and a resumed collect opens the stale alert.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TMP=$(mktemp -d /tmp/pool-watermark-smoke.XXXXXX)
trap 'rm -rf "$TMP"' EXIT
BIN="$TMP/bridge"
STATE="$TMP/state"
DB="$STATE/bridge.db"
STALE="$STATE/stale.db"
mkdir -p "$STATE" "$TMP/tr"

echo "== build =="
(cd "$ROOT" && go build -o "$BIN" ./cmd/bridge)
echo "build_rc=0"

now=$(date +%s)
cat >"$TMP/backends.json" <<JSON
{"backends":[
 {"name":"colab-a","kind":"colab","session":true},
 {"name":"kaggle-a","kind":"kaggle","session":true},
 {"name":"local-a","local":true,"session":true}
]}
JSON
cat >"$TMP/leases.json" <<'JSON'
{"version":1,"leases":{}}
JSON
for f in colab kaggle modelscope; do
  printf '{"version":1,"leases":[]}\n' >"$TMP/$f.json"
done
printf '{"ts":%s,"id":"s1","kind":"START"}\n' "$now" >"$TMP/sessions.jsonl"
cat >"$TMP/relay-status.json" <<JSON
{"version":1,"updated":$now,"groups":[
 {"id":"18881","enabled":true,"agents":3,"members":["colab-a","colab-a-1","colab-a-2"],"backends":["colab-a"],"updated":$now},
 {"id":"18882","enabled":true,"agents":3,"members":["kaggle-a","kaggle-a-1","kaggle-a-2"],"backends":["kaggle-a"],"updated":$now},
 {"id":"18883","enabled":true,"agents":3,"members":["local-a","local-a-1","local-a-2"],"backends":["local-a"],"updated":$now}
]}
JSON

collect() {
  local db=$1
  BRIDGE_STATE_DIR="$STATE" "$BIN" db collect-dash -once -json \
    -db "$db" -backends "$TMP/backends.json" -leases "$TMP/leases.json" \
    -colab-lease "$TMP/colab.json" -kaggle-lease "$TMP/kaggle.json" \
    -modelscope-lease "$TMP/modelscope.json" \
    -sessions "$TMP/sessions.jsonl" -relay-status "$TMP/relay-status.json"
}

echo "== cold start collect (db absent) =="
test ! -e "$DB"
collect "$DB" >"$TMP/collect.json"
echo "collect_rc=0"
"$BIN" db supply -db "$DB" -json >"$TMP/supply.json"
python3 - "$TMP/supply.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
assert s["observed_at_ms"] > 0, s
pools = {p["pool"]: p for p in s["pools"]}
assert pools, s
for name in ("colab", "kaggle", "resident"):
    assert name in pools, (name, pools)
    assert pools[name]["relay_observed"] is True, (name, pools[name])
    assert pools[name]["relay_agents"] == 3, (name, pools[name])
print("cold_start_supply_rc=0 pools=%s observed_at_ms=%d" % (sorted(pools), s["observed_at_ms"]))
PY

echo "== backdate a copy by 2h, snapshot must be stale/UNKNOWN =="
python3 - "$DB" "$STALE" <<'PY'
import sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
s = sqlite3.connect(src)
d = sqlite3.connect(dst)
s.backup(d)
d.execute("UPDATE pool_watermark SET observed_at_ms = observed_at_ms - 2*60*60*1000")
d.commit()
d.close(); s.close()
PY
"$BIN" snapshot -json -bridge-db "$STALE" -state-dir "$STATE" -transcripts "$TMP/tr" -inbox "$STATE/lane-inbox" >"$TMP/snapshot-stale.json"
echo "snapshot_stale_rc=0"
python3 - "$TMP/snapshot-stale.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
sup = s["supply"]
assert sup["status"] == "stale", sup
pools = {p["pool"]: p for p in sup["pools"]}
for name in ("colab", "kaggle", "resident"):
    assert "relay_agents" not in pools[name], (name, pools[name])
assert any("no open watermark_stale alert" in e for e in s["errors"]), s["errors"]
print("stale_unknown_rc=0 status=%s agents_omitted=colab,kaggle,resident errors=%d" % (sup["status"], len(s["errors"])))
PY

echo "== db supply -max-age must refuse the stale ledger =="
set +e
"$BIN" db supply -db "$STALE" -max-age 5m >"$TMP/supply-stale.out" 2>"$TMP/supply-stale.err"
rc=$?
set -e
cat "$TMP/supply-stale.out" "$TMP/supply-stale.err"
test "$rc" -eq 1
echo "supply_max_age_rc=$rc"

echo "== resumed collect opens watermark_stale =="
collect "$STALE" >"$TMP/collect2.json"
"$BIN" db supply -db "$STALE" -json >"$TMP/supply2.json"
python3 - "$TMP/supply2.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
keys = [a["dedupe_key"] for a in s["open_alerts"]]
assert "watermark_stale:supply" in keys, keys
print("stale_alert_rc=0 open_alerts=%s" % keys)
PY
test "$(find "$STATE/lane-inbox" -type f | wc -l)" -gt 0
echo "inbox_events=$(find "$STATE/lane-inbox" -type f | wc -l)"
echo "SMOKE_RC=0"
