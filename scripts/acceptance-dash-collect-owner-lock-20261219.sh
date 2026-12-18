#!/usr/bin/env bash
# Black-box acceptance: collect-dash must publish through the state-owner
# single-writer socket (not grab a direct SQLite writer lock), while dash
# still starts and serves /api/state from the collected unified DB.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/lane-dash-ownerlock-smoke-XXXXXX")"
owner_pid=""
dash_pid=""
cleanup() {
  if [ -n "$dash_pid" ]; then kill "$dash_pid" 2>/dev/null || true; wait "$dash_pid" 2>/dev/null || true; fi
  if [ -n "$owner_pid" ]; then kill "$owner_pid" 2>/dev/null || true; wait "$owner_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

bin="$work/bridge"
go build -o "$bin" "$repo/cmd/bridge"

fixture="$work/fixture"
home="$work/home"
sockdir="$work/sock"
mkdir -p "$fixture" "$home" "$sockdir"
chmod 700 "$sockdir"

python3 - "$fixture" <<'PY'
import json, sys
from pathlib import Path
d = Path(sys.argv[1])
(d / "backends.json").write_text(json.dumps({"backends": [
    {"name": "local-a", "local": True, "priority": 10, "session": True, "exec": True, "max_concurrent": 2},
    {"name": "colab-a", "url": "http://127.0.0.1:19001", "priority": 5, "kind": "colab", "session": True, "max_concurrent": 1},
    {"name": "kaggle-a", "url": "http://127.0.0.1:19002", "priority": 1, "kind": "kaggle", "session": True, "max_concurrent": 1},
]}, ensure_ascii=False))
(d / "leases.json").write_text(json.dumps({"version": 1, "leases": {
    "k1": {"key": "k1", "agent": "pi", "backend": "local-a", "mode": "local", "pid": 123,
           "created_at": 1797624900, "heartbeat_at": 1797624905,
           "session_id": "secret-session", "resume_token": "secret-token"},
    "k2": {"key": "k2", "agent": "pi", "backend": "local-a", "mode": "local", "pid": 124,
           "created_at": 1797624900, "heartbeat_at": 1797624906},
}}))
(d / "colab-lease.json").write_text(json.dumps({"version": 1, "leases": [{
    "id": "cl1", "backend": "colab-a", "status": "active", "role": "active",
    "started": 1797624900, "updated": 1797624905, "expires_at": 1797628500,
}]}))
(d / "kaggle-lease.json").write_text(json.dumps({"version": 1, "leases": []}))
(d / "modelscope-lease.json").write_text(json.dumps({"version": 1, "leases": []}))
lines = []
base = 1797624900
lines.append(json.dumps({"ts": base, "id": "s-long", "kind": "START", "backend": "colab-a", "trace": "tr-long"}))
for i in range(300):
    lines.append(json.dumps({"ts": base + 1 + i, "id": "s-long", "kind": "HEARTBEAT",
                             "backend": "colab-a", "trace": "tr-long", "ms": 1000 + i,
                             "reason": "heartbeat-" + ("x" * 40)}))
lines.append(json.dumps({"ts": base, "id": "s-short", "kind": "START", "backend": "kaggle-a", "trace": "tr-short"}))
lines.append(json.dumps({"ts": base + 2, "id": "s-short", "kind": "END", "backend": "kaggle-a",
                         "trace": "tr-short", "code": 0, "ms": 2000}))
(d / "sessions.jsonl").write_text("\n".join(lines) + "\n")
PY

db="$fixture/run.db"
sock="$sockdir/owner.sock"

echo "== start owner =="
"$bin" db serve -db "$db" -socket "$sock" >"$work/owner.out" 2>"$work/owner.err" &
owner_pid=$!
for _ in $(seq 1 100); do
  [ -S "$sock" ] && break
  if ! kill -0 "$owner_pid" 2>/dev/null; then
    echo "FAIL: owner exited early" >&2
    cat "$work/owner.err" >&2
    exit 1
  fi
  sleep 0.05
done
[ -S "$sock" ] || { echo "FAIL: owner socket not ready" >&2; cat "$work/owner.err" >&2; exit 1; }
echo "owner_socket=$sock"

echo "== FAIL_TO_PASS: collect-dash through owner socket =="
set +e
BRIDGE_DB_SOCKET="$sock" "$bin" db collect-dash -once -json \
  -db "$db" \
  -backends "$fixture/backends.json" -leases "$fixture/leases.json" \
  -colab-lease "$fixture/colab-lease.json" -kaggle-lease "$fixture/kaggle-lease.json" \
  -modelscope-lease "$fixture/modelscope-lease.json" -sessions "$fixture/sessions.jsonl" \
  >"$work/collect.json" 2>"$work/collect.err"
collect_rc=$?
set -e
echo "collect_rc=$collect_rc"
echo "collect_stdout=$(cat "$work/collect.json")"
if [ -s "$work/collect.err" ]; then echo "collect_stderr=$(cat "$work/collect.err")"; fi
if [ "$collect_rc" -ne 0 ]; then
  echo "FAIL: collect-dash failed under active owner" >&2
  exit 1
fi
python3 - "$work/collect.json" "$db" <<'PY'
import json, sys
res = json.load(open(sys.argv[1]))
want = {"components": 3, "leases": 3, "sessions": 2, "events": 303}
if not res.get("ok"):
    raise SystemExit(f"FAIL: ok != true: {res}")
if res.get("target") != sys.argv[2]:
    raise SystemExit(f"FAIL: target={res.get('target')!r} want {sys.argv[2]!r}")
for domain, rows in want.items():
    got = res.get(domain, {}).get("rows")
    obs = res.get(domain, {}).get("observation") or {}
    if got != rows or not res[domain].get("present") or obs.get("row_count") != rows:
        raise SystemExit(f"FAIL: {domain} rows={got} obs={obs} want {rows}")
print("PASS: collect-dash published 3/3/2/303 through socket")
PY

echo "== invariant: direct writer still fenced =="
set +e
"$bin" db migrate -db "$db" -json >"$work/migrate.json" 2>"$work/migrate.err"
migrate_rc=$?
set -e
echo "direct_writer_rc=$migrate_rc"
echo "direct_writer_stdout=$(cat "$work/migrate.json")"
if [ -s "$work/migrate.err" ]; then echo "direct_writer_stderr=$(cat "$work/migrate.err")"; fi
if [ "$migrate_rc" -eq 0 ] || ! grep -q "sqlite writer ownership conflict" "$work/migrate.json" "$work/migrate.err"; then
  echo "FAIL: direct writer was not fenced while owner is active" >&2
  exit 1
fi
echo "PASS: single-writer lock still fences direct writers"

echo "== PASS_TO_PASS: dash startup + /api/state =="
port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
auth="$work/auth"
printf 'admin:pw\n' >"$auth"
chmod 600 "$auth"
HOME="$home" BRIDGE_DB_READ=components,leases,sessions,events \
  "$bin" dash -listen "127.0.0.1:$port" -interval 1 -auth-file "$auth" \
  -config "$fixture/backends.json" -leases "$fixture/leases.json" \
  -colab-lease "$fixture/colab-lease.json" -kaggle-lease "$fixture/kaggle-lease.json" \
  -modelscope-lease "$fixture/modelscope-lease.json" -events-file "$fixture/sessions.jsonl" \
  -bridge-db "$db" -bridge-db-socket "$sock" -legacy-sqlite-reads \
  -state "$work/dash-history.jsonl" -tasks "" -queue-state "" \
  >"$work/dash.out" 2>"$work/dash.err" &
dash_pid=$!
state=""
for _ in $(seq 1 100); do
  if ! kill -0 "$dash_pid" 2>/dev/null; then
    echo "FAIL: dash exited early" >&2
    cat "$work/dash.err" >&2
    exit 1
  fi
  set +e
  state="$(curl -fsS -u admin:pw "http://127.0.0.1:$port/api/state?full=1" 2>"$work/curl.err")"
  curl_rc=$?
  set -e
  if [ "$curl_rc" -eq 0 ] && [ -n "$state" ]; then
    if printf '%s' "$state" | python3 -c 'import json,sys; s=json.load(sys.stdin); d={e.get("source"):e for e in (s.get("data_sources") or [])}; sys.exit(0 if all((d.get(x) or {}).get("status")=="ok" for x in ("components","leases","sessions","events")) else 1)' 2>/dev/null; then break; fi
  fi
  sleep 0.1
done
if [ -z "$state" ]; then
  echo "FAIL: /api/state did not respond" >&2
  cat "$work/dash.err" >&2
  cat "$work/curl.err" >&2
  exit 1
fi
printf '%s' "$state" >"$work/state.json"
python3 - "$work/state.json" <<'PY'
import json, sys
snap = json.load(open(sys.argv[1]))
items = snap.get("data_sources") or []
ds = {e.get("source"): e for e in items if isinstance(e, dict)}
want = {"components": 3, "leases": 3, "sessions": 2, "events": 303}
for domain, rows in want.items():
    d = ds.get(domain) or {}
    if d.get("status") != "ok" or not d.get("observed") or d.get("detail") != f"rows={rows}":
        raise SystemExit(f"FAIL: data_sources[{domain}]={d} want rows={rows} all={json.dumps(ds, ensure_ascii=False)}")
print(f"PASS: /api/state rev={snap.get('rev')} state_bytes={len(json.dumps(snap, ensure_ascii=False))}")
for d in ("components", "leases", "sessions", "events"):
    print(f"data_sources[{d}]={json.dumps(ds[d], ensure_ascii=False, sort_keys=True)}")
PY

kill "$dash_pid" 2>/dev/null || true
wait "$dash_pid" 2>/dev/null || true
dash_pid=""
kill "$owner_pid" 2>/dev/null || true
wait "$owner_pid" 2>/dev/null || true
owner_pid=""

echo "== DB row counts after owner stop =="
python3 - "$db" <<'PY'
import sqlite3, sys
con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
counts = {t: con.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
          for t in ("backends", "leases", "sessions", "events", "source_observations")}
print("counts", counts)
want = {"backends": 3, "leases": 3, "sessions": 2, "events": 303, "source_observations": 4}
if counts != want:
    raise SystemExit(f"FAIL: counts={counts} want={want}")
print("PASS: unified DB contents match one real collection pass")
PY
echo "ACCEPTANCE_PASS"
