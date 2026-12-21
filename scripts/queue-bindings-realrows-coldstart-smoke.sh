#!/usr/bin/env bash
# Failing-first cold-start fixture for real lane_queue / lane_bindings rows.
#
# Deploy form: empty DB -> one reconciler-owner round via the real Docker
# entrypoint -> real bridge binary. The dispatch ledger seeds one started lane;
# a healthy owner must materialize real lane_queue and lane_bindings rows
# alongside lanes/lane_events/dynconc_ticks. A second owner round must be
# idempotent (no duplicate queue/binding rows and no binding epoch bump).
#
# Docker itself is not required; this exercises the deploy entrypoint + binary
# + SQLite DB path. Exit 0 only when all tables have real rows and restart is
# idempotent.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/queue-bindings-realrows.XXXXXX")"
BIN="${BRIDGE_BIN:-$WORK/bridge}"
if [ ! -x "$BIN" ]; then
  (cd "$ROOT" && go build -o "$BIN" ./cmd/bridge)
fi

DB="$WORK/state/bridge.db"
TRANSCRIPTS="$WORK/transcripts"
INBOX="$WORK/inbox"
HOME_DIR="$WORK/home"
mkdir -p "$TRANSCRIPTS" "$INBOX" "$HOME_DIR"
DISPATCH_LEDGER="$WORK/dispatches.jsonl"
cat >"$DISPATCH_LEDGER" <<'JSONL'
{"dispatch_id":"disp-queue-realrows-20261222","execution_ref":"exec-queue-realrows-1","seq":1,"ts_ms":1766361600000,"kind":"started","agent":"pi","lane_id":"lane-queue-realrows-20261222","external_id":"ext-queue-realrows-20261222"}
JSONL

if [ -e "$DB" ]; then
  echo "FAIL: db must start absent: $DB" >&2
  exit 1
fi
echo "fixture_work=$WORK"
echo "db_before=ABSENT"

run_owner_round() {
  local round="$1"
  local log="$WORK/owner-round-${round}.log"
  local rc=0
  set +e
  HOME="$HOME_DIR" \
  BRIDGE_BIN="$BIN" \
  BRIDGE_RECONCILER_MODE=shadow \
  BRIDGE_RECONCILER_ONCE=1 \
  BRIDGE_DB="$DB" \
  CODEG_ACP_TRANSCRIPTS="$TRANSCRIPTS" \
  BRIDGE_LANE_INBOX="$INBOX" \
  BRIDGE_DISPATCH_LEDGER="$DISPATCH_LEDGER" \
  BRIDGE_TASKS="$WORK/missing-tasks.jsonl" \
  CODEG_DB="$WORK/missing-codeg.db" \
  BRIDGE_LANE_QUEUE="$WORK/missing-lane-queue.db" \
  BRIDGE_PLAN_PATH="" \
    "$ROOT/deploy/docker/entrypoint-reconciler-owner.sh" >"$log" 2>&1
  rc=$?
  set -e
  echo "owner_round_${round}_rc=$rc"
  cat "$log"
  if [ "$rc" -ne 0 ]; then
    echo "FAIL: owner round ${round} exited rc=$rc" >&2
    return "$rc"
  fi
}

run_owner_round 1
python3 - "$DB" "round1" <<'PY'
import sqlite3
import sys

db, label = sys.argv[1], sys.argv[2]
con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
tables = ["lanes", "lane_events", "dynconc_ticks", "lane_queue", "lane_bindings"]
counts = {t: con.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0] for t in tables}
for t in tables:
    print("count %s=%d" % (t, counts[t]))
if counts["lane_queue"] < 1:
    sys.exit("FAIL: lane_queue has 0 rows after one owner round on empty DB")
if counts["lane_bindings"] < 1:
    sys.exit("FAIL: lane_bindings has 0 rows after one owner round on empty DB")
if any(counts[t] < 1 for t in ("lanes", "lane_events", "dynconc_ticks")):
    sys.exit("FAIL: owner baseline table has 0 rows: %r" % counts)
q = con.execute(
    "SELECT ticket_id, dispatch_id, lane_id, state FROM lane_queue ORDER BY ticket_id LIMIT 1"
).fetchone()
print("row lane_queue=%r" % (q,))
b = con.execute(
    "SELECT lane_id, lease_id, lease_epoch, session_id FROM lane_bindings ORDER BY lane_id LIMIT 1"
).fetchone()
print("row lane_bindings=%r" % (b,))
PY

run_owner_round 2
python3 - "$DB" "round2" <<'PY'
import sqlite3
import sys

db, label = sys.argv[1], sys.argv[2]
con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
tables = ["lanes", "lane_events", "dynconc_ticks", "lane_queue", "lane_bindings"]
counts = {t: con.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0] for t in tables}
for t in tables:
    print("count %s=%d" % (t, counts[t]))
if counts["lanes"] != 1 or counts["lane_events"] != 1:
    sys.exit("FAIL: restart duplicated lanes/lane_events: %r" % counts)
if counts["lane_queue"] != 1:
    sys.exit("FAIL: restart duplicated lane_queue rows: %r" % counts)
if counts["lane_bindings"] != 1:
    sys.exit("FAIL: restart duplicated lane_bindings rows: %r" % counts)
if counts["dynconc_ticks"] < 2:
    sys.exit("FAIL: restart did not run a fresh tick: %r" % counts)
branch = con.execute(
    "SELECT lane_id, lease_id, lease_epoch, session_id FROM lane_bindings ORDER BY lane_id LIMIT 1"
).fetchone()
if branch is None or branch[2] != 1:
    sys.exit("FAIL: restart changed lane_bindings lease_epoch: %r" % (branch,))
print("row lane_bindings_after_restart=%r" % (branch,))
PY
echo "RESULT=PASS queue_bindings_realrows_coldstart"
