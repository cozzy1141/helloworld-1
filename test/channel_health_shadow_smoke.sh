#!/usr/bin/env bash
# End-to-end smoke for the S2 classification shadow decision log.
# Starts the real bridge binary, loads a real config, resolves the key path,
# writes real JSONL shadow rows and checks the bounded cutover exit.
# Local temp dirs only; never contacts a real model.
set -euo pipefail

BIN="${1:-}"
if [[ -z "$BIN" ]]; then
  echo "usage: $0 /path/to/bridge-binary" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/channel-health-shadow-smoke.XXXXXX")"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

export SMOKE_SHADOW_KEY="smoke-shadow-dummy-$(date +%s%N)"
CFG="$TMP/config.json"
STATE="$TMP/state/main.json"
LOG="$TMP/shadow/decisions.jsonl"
NOW_MS="$(python3 -c 'import time; print(int(time.time()*1000))')"

# Cold start: $TMP is an empty dir; state and log do not exist yet.
mkdir -p "$(dirname "$STATE")"
cat >"$STATE" <<JSON
{"version":1,"channels":{
  "TEMP_MODEL":{"id":"TEMP_MODEL","state":"open","classification":"rate_limited","consecutive_failures":2,"last_probe_at_ms":$NOW_MS,"observed_pass":true,"quota":1},
  "subq":{"id":"subq","state":"open","classification":"auth_disabled","consecutive_failures":1,"last_probe_at_ms":$NOW_MS},
  "STABLE_MODEL":{"id":"STABLE_MODEL","state":"closed","classification":"ok","last_probe_at_ms":$NOW_MS}
}}
JSON

cat >"$CFG" <<JSON
{
  "lane_id": "channel-health-shadow-smoke",
  "freshness_s": 300,
  "state_path": "$STATE",
  "inbox_root": "$TMP/inbox",
  "channels": [
    {"id":"STABLE_MODEL","provider":"gptload","base_url":"https://stable.invalid/v1","model":"deepseek-v4.1-flash","api_key_ref":"\$SMOKE_SHADOW_KEY","paid":true},
    {"id":"subq","provider":"subq","base_url":"https://subq.invalid/v1","model":"subq-model","api_key_ref":"\$SMOKE_SHADOW_KEY"},
    {"id":"TEMP_MODEL","provider":"temp","base_url":"https://temp.invalid/v1","model":"temp-model","api_key_ref":"\$SMOKE_SHADOW_KEY","placeholder":true}
  ],
  "chains": {
    "p0": ["TEMP_MODEL","subq","STABLE_MODEL"],
    "normal": ["TEMP_MODEL","subq","STABLE_MODEL"],
    "volume": ["TEMP_MODEL","subq","STABLE_MODEL"]
  }
}
JSON

OUT="$TMP/out.json"
MAX_OUT="$TMP/max.json"
"$BIN" channel-health shadow -config "$CFG" -kind normal -log "$LOG" -json >"$OUT"
"$BIN" channel-health shadow -config "$CFG" -kind normal -log "$LOG" -shadow-max 48h -json >"$MAX_OUT"

# Missing state is a real lifecycle case: empty state, no crash, still 3 rows.
MISSING_OUT="$TMP/missing.json"
"$BIN" channel-health shadow -config "$CFG" -state "$TMP/does-not-exist.json" -kind p0 -json >"$MISSING_OUT"

# Key path is real: without the env key the STABLE member cannot resolve.
NO_KEY_OUT="$TMP/nokey.json"
env -u SMOKE_SHADOW_KEY "$BIN" channel-health shadow -config "$CFG" -kind normal -json >"$NO_KEY_OUT"

python3 - "$OUT" "$MAX_OUT" "$MISSING_OUT" "$NO_KEY_OUT" "$LOG" <<'PY'
import json, sys
out, max_out, missing_out, no_key_out, log = sys.argv[1:]

def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)

d = load(out)
assert d["ok"] is True, d
assert d["shadow"] is True and d["applied"] is False, d
assert len(d["members"]) == 3 and len(d["transfers"]) == 2, d
assert [m["id"] for m in d["members"]] == ["TEMP_MODEL", "subq", "STABLE_MODEL"], d
assert d["selected"] == "STABLE_MODEL", d
assert d["members"][0]["transfer_after"] == 2 and d["members"][1]["transfer_after"] == 1, d
assert d["transfers"][0]["would_transfer"] and d["transfers"][1]["would_transfer"], d
delta = d["cutover_exit_at_ms"] - d["generated_at_ms"]
assert 12 * 3600 * 1000 <= delta <= 25 * 3600 * 1000, delta

m = load(max_out)
assert m["cutover_max_ms"] == 24 * 3600 * 1000, m
assert m["cutover_exit_at_ms"] - m["generated_at_ms"] <= 25 * 3600 * 1000, m

miss = load(missing_out)
assert len(miss["members"]) == 3 and miss["ok"] is True, miss

nokey = load(no_key_out)
stable = [x for x in nokey["members"] if x["id"] == "STABLE_MODEL"][0]
assert stable["healthy"] is False and stable["reason"] == "binding_unresolved", stable

with open(log, encoding="utf-8") as f:
    rows = [json.loads(line) for line in f if line.strip()]
assert len(rows) == 2, rows
assert all(r["shadow"] is True and r["applied"] is False for r in rows), rows
assert rows[0]["cutover_exit_at_ms"] == rows[1]["cutover_exit_at_ms"], rows
assert all(len(r["members"]) == 3 for r in rows), rows
raw = open(log, encoding="utf-8").read()
assert "smoke-shadow-dummy" not in raw, "secret leaked into shadow log"
print(f"PASS channel_health_shadow_smoke members=3 transfers=2 rows={len(rows)} exit_delta_h={delta/3600000:.1f}")
PY

MODE="$(stat -c %a "$LOG")"
[[ "$MODE" == "600" ]] || { echo "shadow log mode=$MODE, want 600" >&2; exit 1; }
echo "PASS channel_health_shadow_log_mode=600 path=$LOG"
