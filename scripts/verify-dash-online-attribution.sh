#!/usr/bin/env bash
# Old-caliber reconciliation for dash DB-read components_online.
#
# Real SQLite rows: 10 colab + 7 kaggle configured backends, but provider
# status only covers 5 colab leases (no kaggle status). Legacy probes therefore
# report colab online=5, kaggle online=0, while the DB collection stores every
# configured row as state=active. The shadow must keep the numeric diff and
# attribute it to the missing provider-status health fact -- never present
# state=active as verified online and never turn a missing observation into 0.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/dash-online-attribution.XXXXXX")"
BIN="${BRIDGE_BIN:-$WORK/bridge}"
if [ ! -x "$BIN" ]; then
  (cd "$ROOT" && go build -o "$BIN" ./cmd/bridge)
fi
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
FX="$WORK/fixture"
mkdir -p "$FX/provider-status" "$WORK/home" "$WORK/state"

python3 - "$FX" <<'PY'
import json, os, sys
fx = sys.argv[1]
backends = []
for i in range(10):
    backends.append({"name": f"colab-{i}", "url": f"http://127.0.0.1:{19000+i}", "provider": "colab", "kind": "colab", "session": True, "exec": True, "max_concurrent": 2, "priority": 10})
for i in range(7):
    backends.append({"name": f"kaggle-{i}", "url": f"http://127.0.0.1:{19100+i}", "provider": "kaggle", "kind": "kaggle", "session": True, "exec": True, "max_concurrent": 2, "priority": 10})
json.dump({"backends": backends}, open(os.path.join(fx, "backends.json"), "w"))
json.dump({"version": 1, "leases": {}}, open(os.path.join(fx, "leases.json"), "w"))
for name in ("colab-lease.json", "kaggle-lease.json", "modelscope-lease.json", "modelscope-ai-lease.json"):
    json.dump({"version": 1, "leases": []}, open(os.path.join(fx, name), "w"))
json.dump({"version": 1, "leases": []}, open(os.path.join(fx, "relay-status.json"), "w"))
open(os.path.join(fx, "sessions.jsonl"), "w").close()
# Only five colab leases have a health fact; the other five colab rows and all
# seven kaggle rows are configured but unverified.
json.dump({"provider": "colab", "kind": "leased", "updated_at": 1798032000, "backends": [
    {"name": f"colab-{i}", "state": "active", "health_ok": True, "sessions": {"active": 1, "max": 2}} for i in range(5)
]}, open(os.path.join(fx, "provider-status", "colab.json"), "w"))
PY

"$BIN" db collect-dash -once -db "$FX/bridge.db" \
  -backends "$FX/backends.json" -leases "$FX/leases.json" \
  -colab-lease "$FX/colab-lease.json" -kaggle-lease "$FX/kaggle-lease.json" \
  -modelscope-lease "$FX/modelscope-lease.json" -modelscope-ai-lease "$FX/modelscope-ai-lease.json" \
  -sessions "$FX/sessions.jsonl" -relay-status "$FX/relay-status.json" >"$WORK/collect.log" 2>&1
echo "collect_rc=0"

HOME="$WORK/home" BRIDGE_STATE_DIR="$WORK/state" \
BRIDGE_DASH_DB_READ_ENABLE=1 DASH_DB_READ_NOW_DATE=2026-12-28 \
"$BIN" dash -listen "127.0.0.1:$PORT" -interval 60 -history 5 -procs 0 \
  -config "$FX/backends.json" -leases "$FX/leases.json" \
  -colab-lease "$FX/colab-lease.json" -kaggle-lease "$FX/kaggle-lease.json" \
  -modelscope-lease "$FX/modelscope-lease.json" -modelscope-ai-lease "$FX/modelscope-ai-lease.json" \
  -state "$WORK/state/history.jsonl" -queue-state '' -placement '' -tasks '' -exec-queue '' -lane-queue '' \
  -executor-telemetry-db '' -relay-control '' -executors '' -executor-dead '' -proxy-status '' -enroll-store '' \
  -admin-file '' -logs-file "$WORK/state/logs.json" -sched '' -modelscope-cn-lease '' -lease-params '' \
  -colab-control '' -colab-health '' -lane-ledger-db '' -bridge-db-socket '' -device-state '' -agents=false \
  -snapshot-transcripts '' -provider-status-dir "$FX/provider-status" -events-file "$FX/sessions.jsonl" \
  -bridge-db "$FX/bridge.db" -legacy-sqlite-reads -relay-status "$FX/relay-status.json" \
  >"$WORK/dash.out" 2>"$WORK/dash.err" &
PID=$!
trap 'kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true' EXIT
sleep 3
curl -fsS "http://127.0.0.1:$PORT/api/state?full=1" >"$WORK/state.json"

python3 - "$WORK/state.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
rep = s.get("db_read_shadow") or {}
pools = {p["pool"]: p for p in rep.get("pools") or []}
print("applied=%s status=%s freshness=%s" % (rep.get("applied"), rep.get("status"), (rep.get("freshness") or {}).get("status")))
print("%-6s %-18s %8s %8s %6s %-7s %s" % ("pool", "metric", "legacy", "db", "delta", "status", "detail"))
for pool in ("colab", "kaggle", "local"):
    for name, m in sorted((pools.get(pool, {}).get("metrics") or {}).items()):
        print("%-6s %-18s %8s %8s %6s %-7s %s" % (
            pool, name, m.get("legacy", "UNKNOWN"), m.get("db", "UNKNOWN"),
            m.get("delta", "-"), m.get("status"), m.get("detail", "")))
errs = []
if rep.get("applied") is not False:
    errs.append("applied must stay false with an unconverged diff")
colab = pools.get("colab", {}).get("metrics", {}).get("components_online", {})
kaggle = pools.get("kaggle", {}).get("metrics", {}).get("components_online", {})
for pool, m, want in (("colab", colab, 5), ("kaggle", kaggle, 7)):
    if m.get("status") != "diff":
        errs.append("%s components_online status=%r want diff" % (pool, m.get("status")))
    if ("unverified=%d" % want) not in (m.get("detail") or ""):
        errs.append("%s components_online detail must name unverified=%d: %r" % (pool, want, m.get("detail")))
    if "no provider-status health fact" not in (m.get("detail") or ""):
        errs.append("%s components_online detail must name the missing health fact" % pool)
if colab.get("legacy") != 5 or colab.get("db") != 10:
    errs.append("colab expected legacy=5 db=10, got %r/%r" % (colab.get("legacy"), colab.get("db")))
if kaggle.get("legacy") != 0 or kaggle.get("db") != 7:
    errs.append("kaggle expected legacy=0 db=7, got %r/%r" % (kaggle.get("legacy"), kaggle.get("db")))
for pool, m in (("colab", colab), ("kaggle", kaggle)):
    if m.get("legacy") is None or m.get("db") is None:
        errs.append("%s components_online must keep both observed numbers, not UNKNOWN" % pool)
if errs:
    for e in errs:
        print("FAIL " + e)
    sys.exit(1)
print("PASS old-caliber online residual attributed per pool")
PY
echo "ATTRIBUTION_VERIFY_RC=$?"
