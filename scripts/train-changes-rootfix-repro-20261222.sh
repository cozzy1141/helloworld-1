#!/usr/bin/env bash
# Fail-first reproduction for the train_changes rootfix lane.
#
# Criterion (fixed for the whole lane, never weakened between red and green):
#   start the REAL reconciler-owner (deploy entrypoint + built binary) on
#   (A) an empty database whose bridge.db does not exist, and
#   (B) a production-shaped v14 copy that already has changes/trains/
#       pipeline_events rows but no train_changes table/ledger row;
#   then train_changes MUST exist, contain >=1 real linked row, and the
#   reconciler-owner status reader MUST report counts.train_changes >= 1.
# Before the rootfix both shapes fail (rc=1); after the rootfix both pass (rc=0).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/train-changes-repro.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
BIN="${BRIDGE_BIN:-$WORK/bridge}"
if [ ! -x "$BIN" ]; then
  (cd "$ROOT" && go build -o "$BIN" ./cmd/bridge)
fi
echo "repro_work=$WORK"
echo "repro_bin=$BIN"

seed_lane() {
  local inbox="$1" lane="$2" commit="$3"
  mkdir -p "$inbox/$lane"
  cat >"$inbox/$lane/0001-done-20261222T000000Z.json" <<JSON
{"event_id":"evt-train-changes-$lane","external_id":"ext-$lane","summary":"train_changes repro","branch":"fix/train-changes-rootfix-20261222","commit":"$commit","marker":"TRAIN-CHANGES-ROOTFIX-DONE","model":"pi"}
JSON
}

run_owner() {
  local db="$1" inbox="$2" transcripts="$3" label="$4"
  local log="$WORK/$label.log"
  local home="$WORK/$label-home"
  mkdir -p "$transcripts" "$home"
  set +e
  HOME="$home" \
  BRIDGE_BIN="$BIN" \
  BRIDGE_RECONCILER_ENABLED=1 \
  BRIDGE_RECONCILER_MODE=shadow \
  BRIDGE_RECONCILER_ONCE=1 \
  BRIDGE_DB="$db" \
  CODEG_ACP_TRANSCRIPTS="$transcripts" \
  BRIDGE_LANE_INBOX="$inbox" \
  BRIDGE_DISPATCH_LEDGER="$WORK/missing-dispatches.jsonl" \
  BRIDGE_TASKS="$WORK/missing-tasks.jsonl" \
  CODEG_DB="$WORK/missing-codeg.db" \
  BRIDGE_LANE_QUEUE="$WORK/missing-lane-queue.db" \
  BRIDGE_PLAN_PATH="" \
    "$ROOT/deploy/docker/entrypoint-reconciler-owner.sh" >"$log" 2>&1
  local rc=$?
  set -e
  echo "owner_${label}_rc=$rc"
  cat "$log"
  if [ "$rc" -ne 0 ]; then
    echo "FAIL: owner ${label} exited rc=$rc" >&2
    return "$rc"
  fi
}

check_train_changes() {
  local db="$1" label="$2"
  python3 - "$db" "$label" "$BIN" <<'PY'
import json
import sqlite3
import subprocess
import sys

db, label, binary = sys.argv[1], sys.argv[2], sys.argv[3]
con = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=5.0)
try:
    table = con.execute(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='train_changes'"
    ).fetchone()[0]
    print("%s_train_changes_table_count=%d" % (label, table))
    if table != 1:
        sys.exit("FAIL[%s]: train_changes table missing" % label)
    cols = {r[1] for r in con.execute("PRAGMA table_info(train_changes)")}
    required_cols = {"train_id", "change_id", "payload_json", "updated_at_ms"}
    if not required_cols.issubset(cols):
        sys.exit("FAIL[%s]: train_changes missing columns %r (have=%r)" %
                 (label, sorted(required_cols - cols), sorted(cols)))
    n = con.execute("SELECT COUNT(*) FROM train_changes").fetchone()[0]
    real = con.execute(
        "SELECT COUNT(*) FROM train_changes WHERE train_id <> '' AND change_id <> '' "
        "AND payload_json <> '' AND payload_json <> '{}'"
    ).fetchone()[0]
    linked = con.execute(
        "SELECT COUNT(*) FROM train_changes tc "
        "JOIN trains t ON t.train_id=tc.train_id AND t.change_id=tc.change_id "
        "JOIN changes c ON c.change_id=tc.change_id"
    ).fetchone()[0]
    orphan = con.execute(
        "SELECT COUNT(*) FROM train_changes tc "
        "LEFT JOIN trains t ON t.train_id=tc.train_id AND t.change_id=tc.change_id "
        "LEFT JOIN changes c ON c.change_id=tc.change_id "
        "WHERE t.train_id IS NULL OR c.change_id IS NULL"
    ).fetchone()[0]
    print("%s_train_changes_rows=%d real=%d linked=%d orphan=%d" %
          (label, n, real, linked, orphan))
    if n < 1 or real < 1 or linked < 1 or orphan != 0:
        sys.exit("FAIL[%s]: train_changes not a real linked relation" % label)
    row = con.execute(
        "SELECT train_id, change_id, state, source, payload_json, updated_at_ms "
        "FROM train_changes ORDER BY train_id LIMIT 1"
    ).fetchone()
    print("%s_train_changes_row=%r" % (label, row))
    try:
        payload = json.loads(row[4])
    except Exception as exc:
        sys.exit("FAIL[%s]: payload_json is not JSON: %s" % (label, exc))
    if payload.get("train_id") != row[0] or payload.get("change_id") != row[1]:
        sys.exit("FAIL[%s]: payload_json does not carry train payload relation" % label)
finally:
    con.close()

proc = subprocess.run(
    [binary, "reconciler-owner", "status", "-db", db, "-max-age", "5m", "-json"],
    capture_output=True, text=True, timeout=30,
)
print("%s_status_rc=%d" % (label, proc.returncode))
if proc.returncode != 0:
    sys.exit("FAIL[%s]: status reader rc=%d stderr=%s" %
             (label, proc.returncode, proc.stderr.strip()))
status = json.loads(proc.stdout)
count = int((status.get("counts") or {}).get("train_changes", 0))
print("%s_status_train_changes_count=%d" % (label, count))
if count < 1:
    sys.exit("FAIL[%s]: status reader did not read train_changes" % label)
print("PASS[%s]: train_changes table+real linked row+status reader" % label)
PY
}

LANE_EMPTY="lane-train-changes-empty-20261222"
DB_EMPTY="$WORK/empty/state/bridge.db"
INBOX_EMPTY="$WORK/empty/inbox"
TRANSCRIPTS_EMPTY="$WORK/empty/transcripts"
seed_lane "$INBOX_EMPTY" "$LANE_EMPTY" "0123456789abcdef0123456789abcdef01234567"
if [ -e "$DB_EMPTY" ]; then
  echo "FAIL: empty case db must start absent: $DB_EMPTY" >&2
  exit 1
fi
echo "=== case A: empty DB ==="
run_owner "$DB_EMPTY" "$INBOX_EMPTY" "$TRANSCRIPTS_EMPTY" empty
check_train_changes "$DB_EMPTY" empty

echo "=== case B: production-shaped v14 DB (existing pipeline rows, no train_changes) ==="
LANE_PROD="lane-train-changes-prodshape-20261222"
DB_PROD="$WORK/prodshape/state/bridge.db"
INBOX_PROD="$WORK/prodshape/inbox"
TRANSCRIPTS_PROD="$WORK/prodshape/transcripts"
seed_lane "$INBOX_PROD" "$LANE_PROD" "89abcdef0123456789abcdef0123456789abcdef"
run_owner "$DB_PROD" "$INBOX_PROD" "$TRANSCRIPTS_PROD" prodshape-seed
python3 - "$DB_PROD" <<'PY'
import sqlite3
import sys

db = sys.argv[1]
con = sqlite3.connect(db, timeout=10)
try:
    # Reproduce the deployed v14 production shape: existing pipeline tables
    # and rows, but no train_changes table and no ledger row for its migration.
    con.execute("DROP TABLE IF EXISTS train_changes")
    con.execute("DELETE FROM schema_migrations WHERE name LIKE '%_train_changes' OR name='train_changes'")
    con.commit()
    n = con.execute(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='train_changes'"
    ).fetchone()[0]
    assert n == 0
finally:
    con.close()
PY
run_owner "$DB_PROD" "$INBOX_PROD" "$TRANSCRIPTS_PROD" prodshape-upgrade
check_train_changes "$DB_PROD" prodshape

echo "REPRO_RESULT=PASS"
