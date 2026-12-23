#!/usr/bin/env bash
# Fail-first acceptance: applied/diff/timer evidence classification.
#
# Exercises the real status CLI (scripts/dash-db-read-cutover-status.sh) with
# fixture state: a PASS needs marker applied=true, a fresh match ledger row and
# a fresh collect log.  A false marker, a diff row, a stale row or an empty
# state dir must not be reported as PASS.
set -uo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/dash-canary-evidence-XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/state" "$work/systemd" "$work/empty" "$work/missing-home"
failures=0
cat >"$work/bin/systemctl" <<'SH'
#!/bin/sh
echo active
SH
chmod +x "$work/bin/systemctl"

write_marker() {
  local applied="$1"
  python3 - "$work/state/dash-db-read-applied.json" "$applied" <<'PY'
import json, sys, time
path, applied = sys.argv[1], sys.argv[2] == "true"
json.dump({"version": 1, "applied": applied, "reason": "enabled" if applied else "default_off",
           "computed_at": int(time.time() * 1000)}, open(path, "w"))
PY
  chmod 600 "$work/state/dash-db-read-applied.json"
}

write_ledger() {
  local status="$1" age_s="$2"
  python3 - "$work/state/dash-db-read-shadow.jsonl" "$status" "$age_s" <<'PY'
import json, sys, time
path, status, age = sys.argv[1], sys.argv[2], int(sys.argv[3])
pools = {p: status for p in ("colab", "kaggle", "local")}
row = {"ts": int(time.time() * 1000) - age * 1000, "applied": False, "read_only": True,
       "status": status, "pools": pools, "freshness": "ok"}
open(path, "w").write(json.dumps(row) + "\n")
PY
}

cp deploy/systemd/bridge-collect-dash.timer deploy/systemd/bridge-collect-dash.service "$work/systemd/"
: >"$work/state/collect-dash.cron.log"
write_marker true
write_ledger match 1

run_case() {
  local name="$1" want_rc="$2"
  shift 2
  local out rc
  out=$(PATH="$work/bin:$PATH" HOME="$work" BRIDGE_DASH_DB_READ_ENABLE=1 BRIDGE_DASH_DB_READ_DISABLED=0 \
    DASH_DB_READ_NOW_DATE=2026-12-28 \
    bash "$repo/scripts/dash-db-read-cutover-status.sh" \
      --evidence-dir "$work/state" --systemd-dir "$work/systemd" \
      --collect-log "$work/state/collect-dash.cron.log" --require-evidence "$@" 2>&1)
  rc=$?
  printf '%s\n' "$out"
  echo "case=$name rc=$rc want_rc=$want_rc"
  if [ "$rc" -ne "$want_rc" ]; then
    echo "FAIL case=$name rc=$rc want=$want_rc"
    failures=$((failures + 1))
    return
  fi
  if [ "$want_rc" -ne 0 ] && printf '%s' "$out" | grep -q 'EVIDENCE_STATUS=PASS'; then
    echo "FAIL case=$name reported PASS"
    failures=$((failures + 1))
  fi
}

# Raw case: no --evidence-dir, so the script must use HOME's default state dir.
# Args after the first three are an env assignment list ending in the command.
run_raw() {
  local name="$1" want_rc="$2" want_text="$3"
  shift 3
  local out rc
  out=$(env HOME="$work/missing-home" "$@" 2>&1)
  rc=$?
  printf '%s\n' "$out"
  echo "case=$name rc=$rc want_rc=$want_rc"
  if [ "$rc" -ne "$want_rc" ]; then
    echo "FAIL case=$name rc=$rc want=$want_rc"
    failures=$((failures + 1))
    return
  fi
  if [ -n "$want_text" ] && ! printf '%s' "$out" | grep -q "$want_text"; then
    echo "FAIL case=$name missing output: $want_text"
    failures=$((failures + 1))
    return
  fi
  if [ "$want_rc" -ne 0 ] && printf '%s' "$out" | grep -q 'EVIDENCE_STATUS=PASS'; then
    echo "FAIL case=$name reported PASS"
    failures=$((failures + 1))
  fi
}

echo "== positive: applied=true + fresh match ledger + fresh collect log =="
run_case positive 0

echo "== applied=false marker is UNKNOWN, not PASS =="
write_marker false
run_case applied_false 2

echo "== diff ledger is FAIL =="
write_marker true
write_ledger diff 1
run_case ledger_diff 1

echo "== stale match ledger is UNKNOWN =="
write_ledger match 10000
run_case ledger_stale 2

echo "== empty state dir is UNKNOWN =="
run_case empty 2 --evidence-dir "$work/empty" --collect-log "$work/empty/missing.log"

echo "== require-evidence with absent state dir is UNKNOWN, never rc=0 =="
run_raw require_evidence_absent_state 2 'EVIDENCE_STATUS=UNKNOWN' \
  BRIDGE_DASH_DB_READ_ENABLE=1 BRIDGE_DASH_DB_READ_DISABLED=0 DASH_DB_READ_NOW_DATE=2026-12-28 \
  bash "$repo/scripts/dash-db-read-cutover-status.sh" --require-evidence

echo "== require-evidence cannot bypass require-enabled =="
run_raw require_enabled_not_bypassed 1 '' \
  BRIDGE_DASH_DB_READ_ENABLE=0 BRIDGE_DASH_DB_READ_DISABLED=0 DASH_DB_READ_NOW_DATE=2026-12-28 \
  bash "$repo/scripts/dash-db-read-cutover-status.sh" --require-evidence --require-enabled

echo "== both require flags: enabled but evidence UNKNOWN stays non-zero =="
run_raw require_both_evidence_unknown 2 'EVIDENCE_STATUS=UNKNOWN' \
  BRIDGE_DASH_DB_READ_ENABLE=1 BRIDGE_DASH_DB_READ_DISABLED=0 DASH_DB_READ_NOW_DATE=2026-12-28 \
  bash "$repo/scripts/dash-db-read-cutover-status.sh" --require-evidence --require-enabled

echo "== switch-only form keeps the old contract =="
out=$(HOME="$work" BRIDGE_DASH_DB_READ_ENABLE=1 DASH_DB_READ_NOW_DATE=2026-12-28 \
  bash "$repo/scripts/dash-db-read-cutover-status.sh" --no-evidence --require-enabled 2>&1)
rc=$?
printf '%s\n' "$out"
echo "switch_only_rc=$rc"
[ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q 'state=enabled' || {
  echo "FAIL switch-only contract"; failures=$((failures + 1)); }

if [ "$failures" -ne 0 ]; then
  echo "RESULT=FAIL dash_canary_evidence failures=$failures"
  exit 1
fi
echo "RESULT=PASS dash_canary_evidence"
