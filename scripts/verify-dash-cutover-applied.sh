#!/usr/bin/env bash
# Fail-first acceptance: applied=true evidence for the dash DB-read cutover.
#
# Regression contract: before the wiring fix the shadow report hardcoded
# applied=false and no persistent marker existed.  With the cutover switch
# explicitly enabled and a continuous shadow-ledger evidence window seeded
# (no date gate exists to simulate), the real dash /api/state must report
# applied=true with
# a persistent 0600 marker.  Malformed evidence is rejected by the integrity
# checker before it is interpreted.
#
# Exit: 0 = applied=true and marker integrity OK; 1 = GAP (not applied yet);
#       2 = malformed evidence (integrity failure); 3 = fixture/runtime error.
set -uo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"
work="$(mktemp -d "${TMPDIR:-/tmp}/dash-applied-verify-XXXXXX")"
bin="${BRIDGE_BIN:-$work/bridge}"
dash_pid=""
cleanup() { dash_cutover_stop 2>/dev/null || true; rm -rf "$work"; }
trap cleanup EXIT
# shellcheck source=lib/dash_cutover_fixture.sh
. "$repo/scripts/lib/dash_cutover_fixture.sh"

echo "== build =="
if [ -n "${BRIDGE_BIN:-}" ]; then
  echo "using BRIDGE_BIN=$bin"
else
  GOMAXPROCS=2 go build -o "$bin" ./cmd/bridge || { echo "BUILD_RC=$?"; exit 3; }
  echo "BUILD_RC=0"
fi

echo "== fixture =="
dash_cutover_make_fixture || exit 3
dash_cutover_start || exit 3
# Wait for the first green snapshot, then seed the continuous evidence
# window applied requires (>=30 frames/>=30min). Seeding before start
# would be broken by the pre-Refresh UNKNOWN ledger frame.
for _ in $(seq 1 60); do
  dash_cutover_shadow || break
  st="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status"))' "$work/shadow.json")"
  [ "$st" = "match" ] && break
  sleep 0.1
done
dash_cutover_seed_ledger || exit 3

echo "== real /api/state shadow report =="
# Refresh runs asynchronously after /healthz; wait (bounded) for the first
evidence-backed snapshot instead of reading the pre-Refresh default.
for _ in $(seq 1 60); do
  if ! dash_cutover_shadow; then
    echo "GAP db_read_shadow missing from real /api/state"
    exit 1
  fi
  applied="$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1])).get("applied")).lower())' "$work/shadow.json")"
  [ "$applied" = "true" ] && break
  sleep 0.1
done
python3 "$repo/scripts/lib/dash_cutover_integrity.py" shadow "$work/shadow.json"
integrity_rc=$?
echo "shadow_integrity_rc=$integrity_rc"
if [ "$integrity_rc" -ne 0 ]; then exit 2; fi

echo "== cutover status negative gates (fail closed) =="
# No date gate: a fake date can neither arm the switch nor block it, and
# without explicit enable the state stays default_off on any date.
for fake in not-a-date 2026-12-27 2999-01-01; do
  out=$(DASH_DB_READ_NOW_DATE="$fake" BRIDGE_DASH_DB_READ_ENABLE=0 BRIDGE_DASH_DB_READ_DISABLED=0 \
    bash "$repo/scripts/dash-db-read-cutover-status.sh" --no-evidence 2>&1)
  fake_rc=$?
  echo "fake_date=$fake rc=$fake_rc $out"
  if ! printf '%s' "$out" | grep -q 'state=default_off'; then
    echo "FAIL DASH_DB_READ_NOW_DATE=$fake armed the switch without enable"
    exit 1
  fi
done
out=$(BRIDGE_DASH_DB_READ_ENABLE=1 BRIDGE_DASH_DB_READ_DISABLED=1 \
  bash "$repo/scripts/dash-db-read-cutover-status.sh" --require-enabled 2>&1)
rollback_rc=$?
echo "rollback_rc=$rollback_rc $out"
if [ "$rollback_rc" -ne 1 ] || ! printf '%s' "$out" | grep -q 'state=rollback_disabled'; then
  echo "FAIL rollback did not win over enable"
  exit 1
fi

echo "== cutover status precondition (enable arms on any date) =="
BRIDGE_DASH_DB_READ_ENABLE=1 \
  bash "$repo/scripts/dash-db-read-cutover-status.sh" >"$work/status.txt" 2>&1
status_rc=$?
cat "$work/status.txt"
echo "status_rc=$status_rc"
if ! grep -q 'state=enabled' "$work/status.txt"; then
  echo "FAIL cutover status did not reach state=enabled with explicit enable"
  exit 1
fi

echo "== persistent applied marker =="
marker="${BRIDGE_DASH_DB_READ_MARKER:-$home/.local/state/bridge/dash-db-read-applied.json}"
echo "marker_path=$marker"
if [ -e "$marker" ]; then
  python3 "$repo/scripts/lib/dash_cutover_integrity.py" marker "$marker"
  marker_rc=$?
  echo "marker_integrity_rc=$marker_rc"
  if [ "$marker_rc" -ne 0 ]; then exit 2; fi
else
  echo "marker_integrity=ABSENT (no writer/reader implemented)"
fi

echo "== applied=true assertion =="
python3 - "$work/shadow.json" "$marker" <<'PY'
import json, os, sys
rep = json.load(open(sys.argv[1])); marker = sys.argv[2]
if rep.get("applied") is not True:
    print("GAP applied=%r want true after explicit cutover enable; marker_exists=%s" %
          (rep.get("applied"), os.path.exists(marker)))
    sys.exit(1)
if rep.get("status") != "match" or rep.get("freshness", {}).get("status") != "ok":
    print("GAP applied=true without green evidence: status=%r freshness=%r" %
          (rep.get("status"), rep.get("freshness", {}).get("status")))
    sys.exit(1)
if not os.path.exists(marker):
    print("GAP applied=true in memory but no persistent marker at %s" % marker)
    sys.exit(1)
print("PASS applied=true and marker present")
PY
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "APPLIED_VERIFY_RC=$rc"
  exit "$rc"
fi

echo "== real rollback clears applied marker =="
dash_cutover_stop
BRIDGE_DASH_DB_READ_ENABLE=0 BRIDGE_DASH_DB_READ_DISABLED=1 dash_cutover_start || exit 3
if ! dash_cutover_shadow; then
  echo "GAP db_read_shadow missing after rollback restart"
  exit 1
fi
python3 - "$work/shadow.json" "$marker" <<'PY'
import json, sys
rep = json.load(open(sys.argv[1])); marker = json.load(open(sys.argv[2]))
if rep.get("applied") is not False:
    print("FAIL rollback applied=%r want false" % rep.get("applied")); sys.exit(1)
if marker.get("applied") is not False or marker.get("reason") != "rollback_disabled":
    print("FAIL rollback marker=%r" % marker); sys.exit(1)
print("PASS rollback applied=false reason=rollback_disabled")
PY
rc=$?
echo "APPLIED_VERIFY_RC=$rc"
exit "$rc"
