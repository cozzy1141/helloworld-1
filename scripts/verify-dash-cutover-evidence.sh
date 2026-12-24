#!/usr/bin/env bash
# Fail-first acceptance: the dash DB read switch is gated by real evidence.
#
# Regression contract: before the wiring fix `applied=true` was written from the
# enable flag + review date alone, so a stale timer or a pool diff still
# reported applied=true (and the read path switched regardless of the marker).
# This script drives the real dash binary against the isolated fixture and
# requires, in order:
#   1. green shadow + continuous ledger window (>=30 frames/>=30min)
#      => applied=true + 0600 marker; a single green frame never applies;
#   2. stale source observation                    => applied=false (never true);
#   3. pool diff (legacy backend absent from DB)    => applied=false (never true);
#   4. rollback escape wins over enable             => applied=false, marker clear.
# A missing/unobserved metric is never accepted as zero or PASS.
#
# Exit: 0 = all phases held; 1 = GAP (baseline regression); 3 = fixture/runtime.
set -uo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"
work="$(mktemp -d "${TMPDIR:-/tmp}/dash-evidence-verify-XXXXXX")"
bin="${BRIDGE_BIN:-$work/bridge}"
dash_pid=""
cleanup() { dash_cutover_stop 2>/dev/null || true; rm -rf "$work"; }
trap cleanup EXIT
# shellcheck source=lib/dash_cutover_fixture.sh
. "$repo/scripts/lib/dash_cutover_fixture.sh"

fail_gap() { echo "GAP $*"; echo "EVIDENCE_VERIFY_RC=1"; exit 1; }

echo "== build =="
if [ -n "${BRIDGE_BIN:-}" ]; then
  echo "using BRIDGE_BIN=$bin"
else
  GOMAXPROCS=2 go build -o "$bin" ./cmd/bridge || { echo "BUILD_RC=$?"; exit 3; }
  echo "BUILD_RC=0"
fi

echo "== fixture =="
dash_cutover_make_fixture || exit 3

# One-shot intervals make the first Refresh the only one, so each phase
# observes exactly the evidence it set up (no second-Refresh cutover flip).
export DASH_CUTOVER_INTERVAL=60
export BRIDGE_DASH_DB_READ_ENABLE=1
unset BRIDGE_DASH_DB_READ_DISABLED BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW

marker="$home/.local/state/bridge/dash-db-read-applied.json"
db="$fixture/bridge.db"

set_observation_age() { # $1 = age in milliseconds
  python3 - "$db" "$1" <<'PY'
import sqlite3, sys, time
db, age = sys.argv[1], int(sys.argv[2])
now = int(time.time() * 1000)
con = sqlite3.connect(db)
rows = con.execute("select source from source_observations").fetchall()
con.execute("update source_observations set observed_at_ms=?", (now - age,))
con.commit()
print("mutated source_observations age_ms=%d rows=%d" % (age, len(rows)))
PY
}

wait_applied() { # $1 = expected applied value
  local want="$1" got=""
  for _ in $(seq 1 120); do
    dash_cutover_shadow || return 1
    got="$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1])).get("applied")).lower())' "$work/shadow.json")"
    [ "$got" = "$want" ] && { echo "applied=$got"; return 0; }
    sleep 0.1
  done
  echo "applied=$got want=$want (timeout)"
  return 1
}

assert_applied_invariant() {
  python3 - "$work/shadow.json" <<'PY'
import json, sys
rep = json.load(open(sys.argv[1]))
bad = [p["pool"] for p in rep.get("pools", []) if p.get("status") != "match"]
fresh = rep.get("freshness", {}).get("status")
if rep.get("applied") is not True:
    print("GAP applied=%r want true" % rep.get("applied")); sys.exit(1)
if rep.get("status") != "match" or bad or fresh != "ok":
    print("GAP applied=true without green evidence: status=%s pools_non_match=%s freshness=%s" %
          (rep.get("status"), bad, fresh))
    sys.exit(1)
print("PASS applied=true gated by match+freshness")
PY
}

echo "== phase 0: single green frame without ledger window must not apply =="
dash_cutover_start || exit 3
wait_applied false || fail_gap "single green frame applied without continuous evidence"
echo "PASS single frame blocked"
dash_cutover_stop

echo "== phase 1: green evidence really applies =="
dash_cutover_start || exit 3
wait_applied false || fail_gap "applied before evidence window seeded"
# Seed after start: the pre-Refresh UNKNOWN snapshot appends a ledger
# frame that correctly breaks a pre-seeded streak.
dash_cutover_seed_ledger || exit 3
wait_applied true || fail_gap "no applied=true on green fixture"
assert_applied_invariant || fail_gap "applied=true was not backed by match+freshness"
python3 "$repo/scripts/lib/dash_cutover_integrity.py" marker "$marker" || exit 3
dash_cutover_stop

echo "== phase 2: stale timer must not apply =="
set_observation_age 3600000 || exit 3
dash_cutover_start || exit 3
wait_applied false || fail_gap "stale timer still reported applied=true"
python3 - "$work/shadow.json" <<'PY'
import json, sys
rep = json.load(open(sys.argv[1]))
if rep.get("freshness", {}).get("status") == "ok":
    print("GAP freshness ok for a one-hour-old observation"); sys.exit(1)
print("PASS stale timer blocked: freshness=%s applied=%s" %
      (rep["freshness"]["status"], rep.get("applied")))
PY
dash_cutover_stop

echo "== phase 3: pool diff must not apply =="
set_observation_age 0 || exit 3
rm -f "$marker"
python3 - "$db" <<'PY'
import sqlite3, sys, time
now = int(time.time() * 1000)
con = sqlite3.connect(sys.argv[1])
con.execute("""insert into backends(backend_id,name,kind,url,priority,session_enabled,
    exec_enabled,max_sessions,state,updated_at,metadata_json)
    values('db-only','db-only','leased','http://127.0.0.1:1',1,1,0,1,'active',?,'{\"provider\":\"colab\"}')""", (now,))
con.commit()
print("inserted DB-only colab component (legacy side has no such backend)")
PY
dash_cutover_start || exit 3
wait_applied false || fail_gap "pool diff still reported applied=true"
python3 - "$work/shadow.json" <<'PY'
import json, sys
rep = json.load(open(sys.argv[1]))
res = [(r.get("name"), r.get("status"), r.get("detail")) for r in rep.get("residuals", [])]
if rep.get("status") == "match" or not any(r[1] == "diff" for r in res):
    print("GAP expected a named diff residual, status=%s residuals=%s" % (rep.get("status"), res))
    sys.exit(1)
print("PASS diff blocked: status=%s residuals=%s" % (rep.get("status"), res))
PY
dash_cutover_stop

echo "== phase 3b: the same diff with an explicitly named residual may apply =="
export BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW="colab/components_online,colab/components_total"
dash_cutover_start || exit 3
wait_applied false || fail_gap "named residual applied before evidence window seeded"
dash_cutover_seed_ledger '[{"name":"colab/components_online","pool":"colab","metric":"components_online","status":"diff","detail":"db-only component"},{"name":"colab/components_total","pool":"colab","metric":"components_total","status":"diff","detail":"db-only component"}]' || exit 3
wait_applied true || fail_gap "named residual was not accepted"
python3 - "$work/shadow.json" <<'PY'
import json, sys
rep = json.load(open(sys.argv[1]))
names = sorted(r["name"] for r in rep.get("residuals", []))
want = ["colab/components_online", "colab/components_total"]
if names != want:
    print("GAP named residual set=%s want=%s" % (names, want)); sys.exit(1)
print("PASS named residual applied: %s" % names)
PY
unset BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW
dash_cutover_stop

echo "== phase 4: rollback escape wins =="
BRIDGE_DASH_DB_READ_ENABLE=0 BRIDGE_DASH_DB_READ_DISABLED=1 dash_cutover_start || exit 3
wait_applied false || fail_gap "rollback still reported applied=true"
dash_cutover_stop

echo "EVIDENCE_VERIFY_RC=0"
