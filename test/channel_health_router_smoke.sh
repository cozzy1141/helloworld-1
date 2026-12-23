#!/usr/bin/env bash
# Real-CLI smoke: channel-health state -> internal/router candidate gate.
# Uses only the local fake OpenAI-compatible upstream; never contacts a real model.
set -euo pipefail

BIN="${1:-}"
if [[ -z "$BIN" ]]; then
  echo "usage: $0 /path/to/bridge-binary" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAKE="$ROOT/test/channel_health_fake_upstream.py"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/channel-health-router-smoke.XXXXXX")"
SERVER_PID=""
cleanup() {
  for p in $SERVER_PID; do kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; done
  rm -rf "$TMP"
}
trap cleanup EXIT

PORT_FILE="$TMP/port"
python3 "$FAKE" "$PORT_FILE" &
SERVER_PID=$!
for _ in $(seq 1 100); do [[ -s "$PORT_FILE" ]] && break; sleep 0.05; done
PORT="$(cat "$PORT_FILE")"
BASE="http://127.0.0.1:$PORT"

export SMOKE_SUBQ_KEY="smoke-dummy-subq-$(date +%s%N)"
export SMOKE_HY_KEY="smoke-dummy-hy-$(date +%s%N)"
STATE="$TMP/channel-health-state.json"
CFG="$TMP/channel-health.json"
cat >"$CFG" <<JSON
{
  "lane_id": "channel-health-router-smoke",
  "freshness_s": 300,
  "short_cooldown_s": 5,
  "max_cooldown_s": 20,
  "probe_timeout_s": 5,
  "state_path": "$STATE",
  "inbox_root": "$TMP/inbox",
  "channels": [
    {"id":"subq","provider":"subq","base_url":"$BASE/subq","model":"smoke-subq-model","api_key_ref":"\$SMOKE_SUBQ_KEY"},
    {"id":"hy","provider":"hy","base_url":"$BASE/hy","model":"smoke-hy-model","api_key_ref":"\$SMOKE_HY_KEY"}
  ],
  "chains": {"p0":["subq","hy"],"normal":["subq","hy"],"volume":["subq","hy"]}
}
JSON

ctl() { # key mode
  python3 - "$PORT" "$1" "$2" <<'PY' >/dev/null
import sys, urllib.request
port, key, mode = sys.argv[1], sys.argv[2], sys.argv[3]
urllib.request.urlopen(f"http://127.0.0.1:{port}/__control?key={key}&mode={mode}").read()
PY
}

# Verify the ticker/probe path writes real rows, then open subq with a 401.
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe-ok.json"
ctl subq auth
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe-auth.json"
python3 - "$STATE" <<'PY'
import json, sys
st = json.load(open(sys.argv[1]))
ch = st["channels"]["subq"]
assert ch["state"] == "open", ch
assert ch["classification"] == "auth_disabled", ch
print(f"state subq: {ch['state']}/{ch['classification']} failures={ch['consecutive_failures']}")
PY

# Remote (fake) execution backends: exec -why in auto mode excludes local ones.
HPORT_FILE="$TMP/health-port"
cat >"$TMP/health.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        body = json.dumps({"ok": True, "active": 0, "max_jobs": 4, "sessions": 0, "max_sessions": 4, "session": True}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_address[1]))
srv.serve_forever()
PY
python3 "$TMP/health.py" "$HPORT_FILE" &
HEALTH_PID=$!
SERVER_PID="$SERVER_PID $HEALTH_PID"
for _ in $(seq 1 100); do [[ -s "$HPORT_FILE" ]] && break; sleep 0.05; done
HPORT="$(cat "$HPORT_FILE")"

BACKENDS="$TMP/backends.json"
cat >"$BACKENDS" <<JSON
{
  "backends": [
    {"name":"subq","url":"http://127.0.0.1:$HPORT","channel_id":"subq","priority":90,"session":true,"exec":true},
    {"name":"hy","url":"http://127.0.0.1:$HPORT","channel_id":"hy","priority":50,"session":true,"exec":true}
  ],
  "health_ttl_s": 30, "health_debounce": 1, "health_debounce_interval_ms": 1,
  "channel_health": {"enabled": true, "config_path": "$CFG", "state_path": "$STATE"}
}
JSON

mkdir -p "$TMP/home"
export HOME="$TMP/home"
export BRIDGE_CONFIG="$BACKENDS"
export BRIDGE_STATE_DIR="$TMP/bridge-state"
export BRIDGE_AFFINITY="$TMP/affinity.json"
export BRIDGE_COLAB_LEASE="$TMP/colab-lease.json"
export BRIDGE_COLAB_CONTROL="$TMP/colab-control.json"
export BRIDGE_COLAB_HEALTH="$TMP/colab-health.json"
export BRIDGE_KAGGLE_LEASE="$TMP/kaggle-lease.json"
export BRIDGE_MODELSCOPE_LEASE="$TMP/modelscope-lease.json"
export BRIDGE_EXECUTOR_DEAD="$TMP/executor-dead.json"
export BRIDGE_SCHED="$TMP/sched.json"

BEFORE="$(sha256sum "$STATE" | cut -d' ' -f1)"
OUT="$("$BIN" exec -config "$BACKENDS" -why -tasks off -- /bin/echo ok 2>"$TMP/exec.err")"
AFTER="$(sha256sum "$STATE" | cut -d' ' -f1)"
printf '%s\n' "$OUT"
[[ "$BEFORE" == "$AFTER" ]] || { echo "FAIL: exec rewrote channel-health state" >&2; exit 1; }
grep -q 'backend=hy' <<<"$OUT" || { echo "FAIL: subq was not gated (backend != hy)" >&2; cat "$TMP/exec.err" >&2; exit 1; }
grep -q 'order=hy' <<<"$OUT" || { echo "FAIL: candidate order still contains subq" >&2; exit 1; }
grep -q 'channel-health: open:auth_disabled (permanent)' <<<"$OUT" || { echo "FAIL: dispatch rejection lost channel-health classification/error class" >&2; exit 1; }

# Half-open recovery: cooldown elapsed + chat+tool dual 200 closes subq and
# dispatch returns to it; a transient 429 needs two probes and then rejects
# with transient classification; a tool-only 429 during half-open stays open.
python3 - "$STATE" <<'PY'
import json, sys, time
p = sys.argv[1]
st = json.load(open(p))
st["channels"]["subq"]["cooldown_until_ms"] = int(time.time() * 1000) - 1
json.dump(st, open(p, "w"))
PY
ctl subq ok
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe-recover.json"
python3 - "$STATE" "$TMP/probe-recover.json" <<'PY'
import json, sys
st = json.load(open(sys.argv[1]))
rep = json.load(open(sys.argv[2]))
ch = st["channels"]["subq"]
r = next(x for x in rep["results"] if x["channel"] == "subq")
assert ch["state"] == "closed" and ch["classification"] == "ok" and ch["observed_pass"], ch
assert r["requests"] == 2 and r.get("error_class", "") == "", r
print("half-open recovery subq: closed/ok requests=2")
PY
OUT="$("$BIN" exec -config "$BACKENDS" -why -tasks off -- /bin/echo ok 2>"$TMP/exec-recover.err")"
printf '%s\n' "$OUT"
grep -q 'backend=subq' <<<"$OUT" || { echo "FAIL: recovered subq not selected" >&2; cat "$TMP/exec-recover.err" >&2; exit 1; }

ctl subq rate
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe-rate1.json"
python3 - "$STATE" "$TMP/probe-rate1.json" <<'PY'
import json, sys
st = json.load(open(sys.argv[1]))
rep = json.load(open(sys.argv[2]))
ch = st["channels"]["subq"]
r = next(x for x in rep["results"] if x["channel"] == "subq")
assert ch["state"] == "closed" and ch["consecutive_failures"] == 1, ch
assert r.get("error_class") == "transient", r
print("transient 429 pass1: closed/failures=1 error_class=transient")
PY
OUT="$("$BIN" exec -config "$BACKENDS" -why -tasks off -- /bin/echo ok 2>"$TMP/exec-rate1.err")"
printf '%s\n' "$OUT"
grep -q 'backend=subq' <<<"$OUT" || { echo "FAIL: single transient 429 removed subq" >&2; cat "$TMP/exec-rate1.err" >&2; exit 1; }

"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe-rate2.json"
python3 - "$STATE" "$TMP/probe-rate2.json" <<'PY'
import json, sys
st = json.load(open(sys.argv[1]))
rep = json.load(open(sys.argv[2]))
ch = st["channels"]["subq"]
r = next(x for x in rep["results"] if x["channel"] == "subq")
assert ch["state"] == "open" and ch["consecutive_failures"] == 2, ch
assert r.get("error_class") == "transient", r
print("transient 429 pass2: open/failures=2 error_class=transient")
PY
OUT="$("$BIN" exec -config "$BACKENDS" -why -tasks off -- /bin/echo ok 2>"$TMP/exec-rate2.err")"
printf '%s\n' "$OUT"
grep -q 'backend=hy' <<<"$OUT" || { echo "FAIL: open rate-limited subq not gated" >&2; cat "$TMP/exec-rate2.err" >&2; exit 1; }
grep -q 'channel-health: open:rate_limited (transient)' <<<"$OUT" || { echo "FAIL: transient classification not surfaced" >&2; exit 1; }

# Half-open tool-only failure must not recover (chat 200 + tool 429).
python3 - "$STATE" <<'PY'
import json, sys, time
p = sys.argv[1]
st = json.load(open(p))
st["channels"]["subq"]["cooldown_until_ms"] = int(time.time() * 1000) - 1
json.dump(st, open(p, "w"))
PY
ctl subq tool_rate
"$BIN" channel-health probe -config "$CFG" -json >"$TMP/probe-toolfail.json"
python3 - "$STATE" "$TMP/probe-toolfail.json" <<'PY'
import json, sys
st = json.load(open(sys.argv[1]))
rep = json.load(open(sys.argv[2]))
ch = st["channels"]["subq"]
r = next(x for x in rep["results"] if x["channel"] == "subq")
assert ch["state"] == "open" and r["requests"] == 2 and r["stage"] == "tool", (ch, r)
assert r.get("error_class") == "transient", r
print("half-open tool-only 429: open/stage=tool requests=2 error_class=transient")
PY

# Shadow mode: the same open subq stays a candidate, but the would-deny and the
# bounded cutover outlet are logged. Once the deadline passes the gate enforces.
python3 - "$BACKENDS" "$(date +%s%3N)" <<'PY'
import json, sys
p, now = sys.argv[1], int(sys.argv[2])
d = json.load(open(p))
d["channel_health"]["mode"] = "shadow"
d["channel_health"]["cutover_at_ms"] = now + 3600_000
json.dump(d, open(p, "w"))
PY
OUT="$("$BIN" exec -config "$BACKENDS" -why -tasks off -- /bin/echo ok 2>"$TMP/exec-shadow.err")"
printf '%s\n' "$OUT"
grep -q 'backend=subq' <<<"$OUT" || { echo "FAIL: shadow filtered subq" >&2; cat "$TMP/exec-shadow.err" >&2; exit 1; }
grep -q 'order=subq,hy' <<<"$OUT" || { echo "FAIL: shadow candidate order lost subq" >&2; exit 1; }

# Expired shadow must enforce the same denial.
python3 - "$BACKENDS" "$(date +%s%3N)" <<'PY'
import json, sys
p, now = sys.argv[1], int(sys.argv[2])
d = json.load(open(p))
d["channel_health"]["cutover_at_ms"] = now - 1000
json.dump(d, open(p, "w"))
PY
OUT="$("$BIN" exec -config "$BACKENDS" -why -tasks off -- /bin/echo ok 2>"$TMP/exec-cutover.err")"
printf '%s\n' "$OUT"
grep -q 'backend=hy' <<<"$OUT" || { echo "FAIL: expired shadow did not enforce" >&2; cat "$TMP/exec-cutover.err" >&2; exit 1; }

# The ticker must persist real tick/result rows for the same channels.
"$BIN" channel-health-ticker -config "$CFG" -db "$TMP/bridge.db" -ticks 1 -tick-id smoke-tick -json >"$TMP/tick.json"
python3 - "$TMP/bridge.db" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
ticks = db.execute("select count(*) from channel_probe_ticks").fetchone()[0]
rows = db.execute("select count(*) from channel_probe_results").fetchone()[0]
assert ticks >= 1 and rows >= 1, (ticks, rows)
print(f"ticker db rows: ticks={ticks} results={rows}")
PY

echo ROUTER_SMOKE_OK
