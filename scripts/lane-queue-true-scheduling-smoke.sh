#!/usr/bin/env bash
# Owner-driven lane_queue scheduling smoke.
#
# Shape: real bridge binary + temp unified DB.
#   1. enqueue 6 tickets through the legacy laneq writer (dual-write mirror);
#   2. shadow owner: would-adopt/would-claim recorded, lane_queue untouched;
#   3. real owner tick 1: adopt mirrors -> native, claim (token+lease);
#   4. append dispatch "started" events, real tick 2: granted -> dispatched;
#   5. append dispatch "receipt" events, real tick 3: dispatched -> completed.
#
# Every owner call is the real resident entrypoint in -once mode; assertions
# read the SQLite rows afterwards. No codeg/agent is spawned by this fixture.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/lane-queue-true-scheduling.XXXXXX")"
BIN="${BRIDGE_BIN:-$WORK/bridge}"
if [ ! -x "$BIN" ]; then
  (cd "$ROOT" && go build -o "$BIN" ./cmd/bridge)
fi

HOME_DIR="$WORK/home"
STATE="$WORK/state"
INBOX="$WORK/inbox"
TRANSCRIPTS="$WORK/transcripts"
mkdir -p "$HOME_DIR" "$STATE" "$INBOX" "$TRANSCRIPTS"
DB="$STATE/bridge.db"
LEGACY="$WORK/lane-queue.db"
DISPATCH_LEDGER="$WORK/dispatch.jsonl"
SHADOW_LEDGER="$WORK/lane-schedule-shadow.jsonl"
MISSING="$WORK/missing.jsonl"

echo "fixture_work=$WORK"
echo "binary=$BIN"

owner_env() {
  HOME="$HOME_DIR" \
  BRIDGE_DB="$DB" \
  BRIDGE_DISPATCH_LEDGER="$DISPATCH_LEDGER" \
  BRIDGE_TASKS="$MISSING" \
  CODEG_DB="$WORK/missing-codeg.db" \
  BRIDGE_LANE_QUEUE="$LEGACY" \
  BRIDGE_PLAN_PATH="" \
  "$@"
}

run_owner() {
  local label="$1"; shift
  local out="$WORK/owner-$label.out"
  local err="$WORK/owner-$label.err"
  echo "CMD[$label]: bridge reconciler-owner serve -once -db $DB -dispatch-ledger $DISPATCH_LEDGER -legacy-db $LEGACY -schedule-mode $*"
  set +e
  owner_env "$BIN" reconciler-owner serve -once \
    -db "$DB" -dispatch-ledger "$DISPATCH_LEDGER" -legacy-db "$LEGACY" \
    -tasks "$MISSING" -codeg-db "$WORK/missing-codeg.db" \
    -inbox-root "$INBOX" -transcript-root "$TRANSCRIPTS" \
    "$@" >"$out" 2>"$err"
  local rc=$?
  set -e
  cat "$out"
  cat "$err" >&2
  echo "rc[$label]=$rc"
  if [ "$rc" -ne 0 ]; then
    echo "FAIL: owner $label rc=$rc" >&2
    exit 1
  fi
}

echo "== enqueue 6 tickets through the real laneq writer =="
for i in 1 2 3 4 5 6; do
  echo "CMD[enqueue-$i]: BRIDGE_DB_ENABLE=lane_queue BRIDGE_DB_WRITE=lane_queue bridge laneq enqueue -dispatch-id d$i"
  BRIDGE_DB_ENABLE=lane_queue BRIDGE_DB_WRITE=lane_queue \
    "$BIN" laneq enqueue -db "$LEGACY" -unified-db "$DB" -ledger "$DISPATCH_LEDGER" \
      -dispatch-id "d$i" -agent pi -dir /work/bridge -prompt-ref "task$i" \
      -lane-id "lane$i" -json >"$WORK/enqueue-$i.json"
  echo "rc[enqueue-$i]=$?"
done
python3 - "$DB" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
rows = c.execute("SELECT COUNT(*), SUM(authority='legacy_mirror'), SUM(state='queued') FROM lane_queue").fetchone()
print("rows_after_enqueue=%r" % (rows,))
assert rows == (6, 6, 6), rows
PY

echo "== shadow: would-* only, zero lane_queue writes =="
python3 - "$DB" >"$WORK/before-shadow.txt" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
print(c.execute("""SELECT COUNT(*), SUM(authority='native'), SUM(claim_token_hash<>''),
 SUM(lease_expires_at>0), SUM(state IN ('granted','dispatched','completed')) FROM lane_queue""").fetchone())
PY
run_owner shadow -schedule-mode shadow -schedule-shadow-ledger "$SHADOW_LEDGER"
python3 - "$DB" >"$WORK/after-shadow.txt" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
print(c.execute("""SELECT COUNT(*), SUM(authority='native'), SUM(claim_token_hash<>''),
 SUM(lease_expires_at>0), SUM(state IN ('granted','dispatched','completed')) FROM lane_queue""").fetchone())
PY
echo "before_shadow=$(cat "$WORK/before-shadow.txt")"
echo "after_shadow=$(cat "$WORK/after-shadow.txt")"
cmp "$WORK/before-shadow.txt" "$WORK/after-shadow.txt"
python3 - "$SHADOW_LEDGER" <<'PY'
import json, sys
entries = [json.loads(line) for line in open(sys.argv[1])]
actions = {}
for e in entries:
    actions[e["action"]] = actions.get(e["action"], 0) + 1
print("shadow_actions=%r" % (actions,))
assert actions.get("would_adopt") == 6, actions
assert actions.get("would_claim") == 6, actions
assert not any(e["action"].startswith(("adopted", "claimed", "dispatched")) for e in entries)
PY

echo "== real tick 1: adopt mirror rows, claim with token+lease =="
run_owner real1 -schedule-mode full -schedule-ready-min 6
python3 - "$DB" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
row = c.execute("""SELECT COUNT(*), SUM(authority='native'), SUM(state='granted'),
 SUM(attempts), SUM(claim_token_hash<>''), SUM(lease_expires_at>0), SUM(owner_instance_id<>'')
 FROM lane_queue""").fetchone()
print("rows_after_claim=%r" % (row,))
assert row == (6, 6, 6, 6, 6, 6, 6), row
PY

echo "== append started events, real tick 2: granted -> dispatched =="
NOW="$(date +%s%3N)"
for i in 1 2 3 4 5 6; do
  printf '{"dispatch_id":"d%s","seq":1,"ts_ms":%s,"kind":"started","lane_id":"lane%s","backend":"local","external_id":"ext%s","working_dir":"/work/bridge"}\n' \
    "$i" "$NOW" "$i" "$i" >>"$DISPATCH_LEDGER"
done
run_owner real2 -schedule-mode full -schedule-ready-min 6
python3 - "$DB" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
row = c.execute("""SELECT COUNT(*), SUM(state='dispatched'), SUM(backend='local'), SUM(dispatched_at>0)
 FROM lane_queue""").fetchone()
print("rows_after_dispatch=%r" % (row,))
assert row == (6, 6, 6, 6), row
PY

echo "== append receipt events, real tick 3: dispatched -> completed =="
NOW=$((NOW + 1))
for i in 1 2 3 4 5 6; do
  printf '{"dispatch_id":"d%s","seq":2,"ts_ms":%s,"kind":"receipt","lane_id":"lane%s","backend":"local","external_id":"ext%s","working_dir":"/work/bridge"}\n' \
    "$i" "$NOW" "$i" "$i" >>"$DISPATCH_LEDGER"
done
run_owner real3 -schedule-mode full -schedule-ready-min 6
python3 - "$DB" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
row = c.execute("""SELECT COUNT(*), SUM(state='completed'), SUM(finished_at>0), SUM(attempts)
 FROM lane_queue""").fetchone()
print("rows_after_complete=%r" % (row,))
assert row == (6, 6, 6, 6), row
PY

echo "RESULT=PASS lane_queue_true_scheduling tickets=6 shadow_writes=0 chain=queued->granted->dispatched->completed"
