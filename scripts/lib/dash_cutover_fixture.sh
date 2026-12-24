#!/usr/bin/env bash
# Shared isolated fixture for the fail-first dash cutover verification scripts.
# Callers must set: repo, work, bin.  Nothing here touches production paths;
# HOME/state are redirected under $work and the fixture DB is a temp SQLite file.

dash_cutover_free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

dash_cutover_make_fixture() {
  fixture="$work/fixture"
  home="$work/home"
  mkdir -p "$fixture" "$home" "$work/state"
  python3 - "$fixture" <<'PY'
import json, sys, time
from pathlib import Path
d = Path(sys.argv[1])
d.joinpath("backends.json").write_text(json.dumps({"backends": []}))
d.joinpath("leases.json").write_text(json.dumps({"version": 1, "leases": {}}))
for name in ("colab-lease.json", "kaggle-lease.json", "modelscope-lease.json", "modelscope-ai-lease.json"):
    d.joinpath(name).write_text(json.dumps({"version": 1, "leases": []}))
d.joinpath("sessions.jsonl").write_text("")
# Fresh observed-empty provider status + readable empty event log give the
# legacy side a real observed zero (not missing-source UNKNOWN), so an empty
# collected DB row can converge to match instead of comparing UNKNOWN.
status_dir = d / "provider-status"
status_dir.mkdir(exist_ok=True)
now = int(time.time())
for pool in ("colab", "kaggle"):
    status_dir.joinpath(pool + ".json").write_text(json.dumps({
        "provider": pool, "kind": "leased", "updated_at": now,
        "backends": [], "events": [],
    }))
PY
  "$bin" db collect-dash -once -json -db "$fixture/bridge.db" \
    -backends "$fixture/backends.json" -leases "$fixture/leases.json" \
    -colab-lease "$fixture/colab-lease.json" -kaggle-lease "$fixture/kaggle-lease.json" \
    -modelscope-lease "$fixture/modelscope-lease.json" -modelscope-ai-lease "$fixture/modelscope-ai-lease.json" \
    -sessions "$fixture/sessions.jsonl" >"$work/collect.json" 2>"$work/collect.err"
  echo "fixture_collect_rc=$? db=$fixture/bridge.db"
}

# dash_cutover_start [extra dash args...]
dash_cutover_start() {
  port="$(dash_cutover_free_port)"
  local ledger=""
  local prev=""
  for arg in "$@"; do
    if [ "$prev" = "--dash-db-read-shadow-ledger" ]; then ledger="$arg"; fi
    prev="$arg"
  done
  HOME="$home" BRIDGE_STATE_DIR="$work/state" BRIDGE_DASH_DB_READ_ENABLE="${BRIDGE_DASH_DB_READ_ENABLE:-1}" \
    BRIDGE_DASH_DB_READ_SHADOW_LEDGER="${BRIDGE_DASH_DB_READ_SHADOW_LEDGER:-$home/.local/state/bridge/dash-db-read-shadow.jsonl}" \
    BRIDGE_DASH_DB_READ_MARKER="${BRIDGE_DASH_DB_READ_MARKER:-$home/.local/state/bridge/dash-db-read-applied.json}" \
    "$bin" dash -listen "127.0.0.1:$port" -interval "${DASH_CUTOVER_INTERVAL:-1}" -history 5 -procs 0 \
    -config "$fixture/backends.json" -leases "$fixture/leases.json" \
    -colab-lease "$fixture/colab-lease.json" -kaggle-lease "$fixture/kaggle-lease.json" \
    -modelscope-lease "$fixture/modelscope-lease.json" -modelscope-ai-lease "$fixture/modelscope-ai-lease.json" \
    -state "$work/history.jsonl" -queue-state '' -placement '' -tasks '' -exec-queue '' -lane-queue '' \
    -executor-telemetry-db '' -relay-control '' -executors '' -executor-dead '' -proxy-status '' -enroll-store '' \
    -admin-file '' -logs-file "$work/logs.json" -sched '' -modelscope-cn-lease '' -lease-params '' \
    -colab-control '' -colab-health '' -lane-ledger-db '' -bridge-db-socket '' -device-state '' -agents=false \
    -snapshot-transcripts '' -provider-status-dir "$fixture/provider-status" -events-file "$fixture/sessions.jsonl" \
    -bridge-db "$fixture/bridge.db" -legacy-sqlite-reads \
    -relay-status "$fixture/relay-status.json" "$@" >"$work/dash.out" 2>"$work/dash.err" &
  dash_pid=$!
  for _ in $(seq 1 150); do
    if ! kill -0 "$dash_pid" 2>/dev/null; then
      wait "$dash_pid" 2>/dev/null; early_rc=$?
      echo "dash_exited_early rc=$early_rc" >&2
      sed -n '1,20p' "$work/dash.err" >&2
      [ "$early_rc" -eq 0 ] && early_rc=1
      return "$early_rc"
    fi
    if curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; then
      if [ -n "$ledger" ]; then
        # First Refresh runs asynchronously; wait for its ledger row so the
        # immediate stop in the fail-first script cannot race the writer.
        for _ in $(seq 1 70); do
          [ -s "$ledger" ] && break
          kill -0 "$dash_pid" 2>/dev/null || break
          sleep 0.1
        done
      fi
      echo "dash_started pid=$dash_pid port=$port"
      return 0
    fi
    sleep 0.1
  done
  echo "dash_start_timeout" >&2
  return 1
}

# Seed a continuous green evidence window (40 frames, 1min apart, ending
# ~1min ago) into the fixture ledger. applied=true requires this window;
# there is no date gate to simulate. Optional $1: JSON list of named
# residuals recorded on every frame (for residual-allowlist phases).
dash_cutover_seed_ledger() {
  local ledger="${BRIDGE_DASH_DB_READ_SHADOW_LEDGER:-$home/.local/state/bridge/dash-db-read-shadow.jsonl}"
  mkdir -p "$(dirname "$ledger")"
  python3 - "$ledger" "${1:-[]}" <<'PY'
import json, sys, time
path, residuals = sys.argv[1], json.loads(sys.argv[2])
now = int(time.time() * 1000)
pools = {p: ("diff" if any(r["pool"] == p for r in residuals) else "match")
         for p in ("colab", "kaggle", "local")}
status = "diff" if residuals else "match"
with open(path, "w") as f:
    for i in range(40):
        ts = now - (40 - i) * 60000
        f.write(json.dumps({
            "ts": ts, "applied": False, "read_only": True, "status": status,
            "pools": pools, "freshness": "ok", "generated_at_ms": ts,
            "legacy_source": "legacy_json_probe",
            "compare_mode": "legacy_vs_db", "residuals": residuals,
        }) + "\n")
print("seeded ledger frames=40 path=%s" % path)
PY
  chmod 600 "$ledger"
}

dash_cutover_stop() {
  if [ -n "${dash_pid:-}" ]; then
    kill "$dash_pid" 2>/dev/null || true
    wait "$dash_pid" 2>/dev/null || true
    dash_pid=""
  fi
}

# Print the db_read_shadow object from the real /api/state endpoint.
dash_cutover_shadow() {
  curl -fsS "http://127.0.0.1:$port/api/state?full=1" >"$work/state.json"
  python3 - "$work/state.json" >"$work/shadow.json" <<'PY'
import json, sys
state = json.load(open(sys.argv[1]))
rep = state.get("db_read_shadow")
if not isinstance(rep, dict):
    print("db_read_shadow missing from /api/state", file=sys.stderr)
    sys.exit(1)
print(json.dumps(rep, sort_keys=True))
PY
}
