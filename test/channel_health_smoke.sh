#!/usr/bin/env bash
# End-to-end smoke for the independent channel-health layer.
# Uses only a local fake OpenAI-compatible upstream; never contacts a real model.
set -euo pipefail

BIN="${1:-}"
if [[ -z "$BIN" ]]; then
  echo "usage: $0 /path/to/bridge-binary" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAKE="$ROOT/test/channel_health_fake_upstream.py"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/channel-health-smoke.XXXXXX")"
SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]]; then kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

PORT_FILE="$TMP/port"
python3 "$FAKE" "$PORT_FILE" &
SERVER_PID=$!
for _ in $(seq 1 100); do
  [[ -s "$PORT_FILE" ]] && break
  sleep 0.05
done
PORT="$(cat "$PORT_FILE")"
BASE="http://127.0.0.1:$PORT"

# Dummy env references only; values are generated locally and are not printed.
export SMOKE_DS_KEY="smoke-dummy-ds-$(date +%s%N)"
export SMOKE_SUBQ_KEY="smoke-dummy-subq-$(date +%s%N)"
export SMOKE_TEMP_KEY="smoke-dummy-temp-$(date +%s%N)"

CFG="$TMP/config.json"
cat >"$CFG" <<JSON
{
  "lane_id": "channel-health-smoke",
  "freshness_s": 300,
  "auth_cooldown_s": 21600,
  "short_cooldown_s": 5,
  "max_cooldown_s": 10,
  "probe_timeout_s": 5,
  "state_path": "$TMP/state/main.json",
  "inbox_root": "$TMP/inbox",
  "channels": [
    {"id":"DS","provider":"gptload","base_url":"$BASE/ds","model":"deepseek-v4.1-flash","api_key_ref":"\$SMOKE_DS_KEY","paid":true},
    {"id":"subq","provider":"subq","base_url":"$BASE/subq","model":"smoke-subq-model","api_key_ref":"\$SMOKE_SUBQ_KEY"},
    {"id":"TEMP_MODEL","provider":"temp","base_url":"$BASE/temp","model":"smoke-temp-model","api_key_ref":"\$SMOKE_TEMP_KEY"}
  ],
  "chains": {
    "p0": ["DS","subq","TEMP_MODEL"],
    "normal": ["TEMP_MODEL","subq","DS"],
    "volume": ["subq","TEMP_MODEL","DS"]
  }
}
JSON

ctl() { # key mode
  python3 - "$PORT" "$1" "$2" <<'PY' >/dev/null
import sys, urllib.request
port, key, mode = sys.argv[1], sys.argv[2], sys.argv[3]
urllib.request.urlopen(f"http://127.0.0.1:{port}/__control?key={key}&mode={mode}").read()
PY
}
assert_py() { # description code args...
  local desc="$1" code="$2"; shift 2
  python3 - "$desc" "$code" "$@" <<'PY'
import json, sys
desc, code = sys.argv[1], sys.argv[2]
args = sys.argv[3:]
ns = {"json": json}
for i in range(0, len(args), 2):
    ns[args[i]] = args[i+1]
try:
    exec(code, ns)
except AssertionError as e:
    print(f"SMOKE ASSERT FAILED [{desc}]: {e}", file=sys.stderr)
    raise
print(f"SMOKE ASSERT OK: {desc}")
PY
}

echo "=== 1. missing state => no_data (not healthy) ==="
"$BIN" channel-health status -config "$CFG" -json >"$TMP/status_missing.json"
assert_py "missing state no_data" '
s=json.load(open(fn))
assert s["ok"] is True and s["state_missing"] is True
assert s["summary"]["healthy"] == 0 and s["summary"]["no_data"] == 3
assert sorted(c["id"] for c in s["channels"] if c["state"] == "no_data" and not c["healthy"]) == ["DS","TEMP_MODEL","subq"]
assert s["generated_at_ms"] > 0 and s["freshness_ttl_ms"] == 300000
' fn "$TMP/status_missing.json"
head -c 900 "$TMP/status_missing.json"; echo

echo "=== 2. all ok => chat+tool probe, closed, decisions P0 DS / normal TEMP / volume subq ==="
ctl ds ok; ctl subq ok; ctl temp ok
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe_ok.json"
assert_py "probe ok chat+tool" '
s=json.load(open(fn))
assert s["ok"] is True and len(s["results"]) == 3
for r in s["results"]:
    assert r["classification"] == "ok", r
    assert r["state"] == "closed" and r["requests"] == 2, r
    assert r.get("cooldown_until_ms", 0) == 0, r
' fn "$TMP/probe_ok.json"
cat "$TMP/probe_ok.json"
for kind in p0 normal volume; do
  "$BIN" channel-health decide -config "$CFG" -kind "$kind" -json >"$TMP/decide_ok_$kind.json"
done
assert_py "decide rules all healthy" '
p0=json.load(open(p0)); normal=json.load(open(normal)); volume=json.load(open(volume))
assert (p0["action"],p0["channel"],p0["reason"],p0["alert"]) == ("dispatch","DS","p0_primary_ok",False), p0
assert (normal["action"],normal["channel"],normal["reason"]) == ("dispatch","TEMP_MODEL","normal_primary_ok"), normal
assert (volume["action"],volume["channel"],volume["reason"]) == ("dispatch","subq","volume_primary_ok"), volume
' p0 "$TMP/decide_ok_p0.json" normal "$TMP/decide_ok_normal.json" volume "$TMP/decide_ok_volume.json"
cat "$TMP/decide_ok_p0.json"

echo "=== 3. classifications: 401 API_KEY_DISABLED / 429 / 503 + breaker open + cooldown ==="
ctl ds auth; ctl subq rate; ctl temp down
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe_fail.json"
assert_py "401/429/503 classification + open + cooldown" '
s=json.load(open(fn))
by={r["channel"]:r for r in s["results"]}
assert (by["DS"]["classification"],by["DS"]["code"],by["DS"]["state"]) == ("auth_disabled","API_KEY_DISABLED","open"), by["DS"]
assert (by["DS"]["cooldown_until_ms"] - s["generated_at_ms"]) >= 6*3600*1000, by["DS"]
assert (by["subq"]["classification"],by["subq"]["code"],by["subq"]["state"]) == ("rate_limited","RATE_LIMITED","open"), by["subq"]
assert (by["TEMP_MODEL"]["classification"],by["TEMP_MODEL"]["code"],by["TEMP_MODEL"]["state"]) == ("upstream_down","UPSTREAM_UNAVAILABLE","open"), by["TEMP_MODEL"]
delta=by["subq"]["cooldown_until_ms"] - s["generated_at_ms"]
assert 4000 <= delta <= 6000, by["subq"]
delta=by["TEMP_MODEL"]["cooldown_until_ms"] - s["generated_at_ms"]
assert 4000 <= delta <= 6000, by["TEMP_MODEL"]
' fn "$TMP/probe_fail.json"
cat "$TMP/probe_fail.json"
"$BIN" channel-health decide -config "$CFG" -kind p0 -json >"$TMP/decide_alldown.json"
assert_py "P0 all channels open => no_dispatch alert" '
d=json.load(open(fn)); assert d["action"]=="no_dispatch" and d["alert"] is True and d.get("channel","")=="", d
' fn "$TMP/decide_alldown.json"
cat "$TMP/decide_alldown.json"

echo "=== 4. timeout via local slow upstream (fresh state) ==="
ctl ds slow; ctl subq slow; ctl temp slow
"$BIN" channel-health probe -config "$CFG" -state "$TMP/state/timeout.json" -inbox-root "$TMP/inbox-timeout" -timeout 100ms -json >"$TMP/probe_timeout.json"
assert_py "timeout classification" '
s=json.load(open(fn)); assert len(s["results"]) == 3
for r in s["results"]:
    assert (r["classification"],r["state"],r["code"],r["stage"]) == ("timeout","open","timeout","chat"), r
' fn "$TMP/probe_timeout.json"
cat "$TMP/probe_timeout.json"

echo "=== 5. cooldown skip, half-open single probe, recovery, P0 degrade + alert ==="
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe_skip.json"
assert_py "inside cooldown skipped with zero requests" '
s=json.load(open(fn)); assert len(s["results"]) == 3
for r in s["results"]:
    assert r.get("skipped", False) is True and r["requests"] == 0 and r["state"] == "open", r
' fn "$TMP/probe_skip.json"
cat "$TMP/probe_skip.json"
sleep 5.2
ctl ds auth; ctl subq ok; ctl temp ok
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe_halfopen.json"
assert_py "half-open recovery subq/temp; DS still auth cooldown skipped" '
s=json.load(open(fn)); by={r["channel"]:r for r in s["results"]}
assert by["DS"].get("skipped") is True and by["DS"]["state"]=="open" and by["DS"]["classification"]=="auth_disabled", by["DS"]
for cid in ("subq","TEMP_MODEL"):
    r=by[cid]; assert (r["classification"],r["state"],r["requests"],r.get("skipped", False)) == ("ok","closed",2,False), r
' fn "$TMP/probe_halfopen.json"
cat "$TMP/probe_halfopen.json"
assert_py "transition events contain open->half_open->closed with cooldown" '
import glob, json
files=glob.glob(inbox+"/channel-health-smoke/*-milestone-*.json")
assert len(files) >= 4, files
evs=[json.load(open(f)) for f in files]
assert all(e.get("channel") and e.get("classification") for e in evs), evs
assert any(e["to_state"]=="open" and e["classification"] in ("auth_disabled","rate_limited","upstream_down") and e.get("cooldown_until") and e.get("cooldown_until_ms") for e in evs)
assert any(e["from_state"]=="open" and e["to_state"]=="half_open" and e["reason"]=="cooldown_elapsed" for e in evs)
assert any(e["from_state"]=="half_open" and e["to_state"]=="closed" and e["reason"]=="probe_ok" for e in evs)
' inbox "$TMP/inbox"
"$BIN" channel-health decide -config "$CFG" -kind p0 -json >"$TMP/decide_p0_degraded.json"
assert_py "P0 DS dead => degrade to subq with alert" '
d=json.load(open(fn)); assert d["action"]=="dispatch" and d["channel"]=="subq" and d["degraded"] is True and d["alert"] is True, d
' fn "$TMP/decide_p0_degraded.json"
cat "$TMP/decide_p0_degraded.json"

echo "=== 6. TEMP_MODEL failure => normal falls back to subq ==="
ctl ds ok; ctl subq ok; ctl temp down
"$BIN" channel-health probe -config "$CFG" -state "$TMP/state/tempfail.json" -inbox-root "$TMP/inbox-tempfail" -json >/dev/null
"$BIN" channel-health decide -config "$CFG" -state "$TMP/state/tempfail.json" -kind normal -json >"$TMP/decide_temp_fallback.json"
assert_py "TEMP_MODEL failed fallback subq" '
d=json.load(open(fn)); assert (d["action"],d["channel"],d["reason"],d["degraded"]) == ("dispatch","subq","temp_model_failed_fallback_subq",True), d
' fn "$TMP/decide_temp_fallback.json"
cat "$TMP/decide_temp_fallback.json"

echo "=== 7. volume: paid DS healthy but free channels dead => no_dispatch, never paid ==="
ctl ds ok; ctl subq down; ctl temp down
"$BIN" channel-health probe -config "$CFG" -state "$TMP/state/volume.json" -inbox-root "$TMP/inbox-volume" -json >/dev/null
"$BIN" channel-health decide -config "$CFG" -state "$TMP/state/volume.json" -kind volume -json >"$TMP/decide_volume.json"
assert_py "volume no paid fallback" '
d=json.load(open(fn))
assert d["action"]=="no_dispatch" and d.get("channel","")=="" and d["alert"] is True, d
assert "DS:paid_fallback_suppressed" in d["rejected"], d
assert d["reason"]=="volume_no_healthy_free_channel_paid_suppressed", d
' fn "$TMP/decide_volume.json"
cat "$TMP/decide_volume.json"

echo "=== 8. forbidden model deepseek-v4.1-flash-1214 rejected at config validation + warning ==="
BADCFG="$TMP/bad-config.json"
cat >"$BADCFG" <<JSON
{
  "state_path": "$TMP/state/bad.json",
  "channels": [
    {"id":"DS","provider":"gptload","base_url":"$BASE/ds","model":"gptload/deepseek-v4.1-flash-1214","api_key_ref":"\$SMOKE_DS_KEY","paid":true}
  ],
  "chains": {"p0":["DS"],"normal":["DS"],"volume":["DS"]}
}
JSON
set +e
"$BIN" channel-health probe -config "$BADCFG" -json >"$TMP/bad.out" 2>"$TMP/bad.err"
BAD_RC=$?
set -e
assert_py "forbidden 1214 rejected + warning" '
raw=open(out).read()+open(err).read()
assert rc != 0, rc
assert "FORBIDDEN model deepseek-v4.1-flash-1214 rejected" in raw, raw
obj=json.load(open(out)); assert obj["ok"] is False and any("deepseek-v4.1-flash-1214" in w for w in obj.get("warnings",[])), obj
' out "$TMP/bad.out" err "$TMP/bad.err" rc "$BAD_RC"
cat "$TMP/bad.out"
cat "$TMP/bad.err"

echo "=== 9. keeper health JSON freshness ==="
"$BIN" channel-health status -config "$CFG" -json >"$TMP/status_final.json"
assert_py "status JSON freshness" '
s=json.load(open(fn)); assert s["ok"] is True and s["state_missing"] is False
by={c["id"]:c for c in s["channels"]}
assert by["DS"]["healthy"] is False and by["DS"]["fresh"] is True and by["DS"]["classification"]=="auth_disabled", by["DS"]
assert by["subq"]["healthy"] is True and by["subq"]["fresh"] is True and by["subq"]["last_probe_at"], by["subq"]
assert by["TEMP_MODEL"]["healthy"] is True and by["TEMP_MODEL"]["fresh"] is True, by["TEMP_MODEL"]
assert s["summary"]["healthy"] == 2 and s["summary"]["unhealthy"] == 1, s["summary"]
' fn "$TMP/status_final.json"
cat "$TMP/status_final.json"

echo "=== 10. no secret/raw response body in outputs, state, or inbox events ==="
for secret in "$SMOKE_DS_KEY" "$SMOKE_SUBQ_KEY" "$SMOKE_TEMP_KEY"; do
  if grep -R -q -- "$secret" "$TMP/state" "$TMP/inbox" "$TMP"/probe_*.json "$TMP"/status_*.json "$TMP"/decide_*.json "$TMP"/bad.*; then
    echo "SMOKE ASSERT FAILED: secret leaked into persisted/output files" >&2
    exit 1
  fi
done
if grep -R -q -- "RAW_BODY_LEAK_MARKER" "$TMP/state" "$TMP/inbox" "$TMP"/probe_*.json "$TMP"/status_*.json "$TMP"/decide_*.json "$TMP"/bad.*; then
  echo "SMOKE ASSERT FAILED: raw upstream response body leaked" >&2
  exit 1
fi
echo "SMOKE ASSERT OK: no secret or raw body leaked; all smoke checks passed"
