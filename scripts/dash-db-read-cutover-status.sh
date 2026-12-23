#!/usr/bin/env bash
# Read-only status/precheck for the dash DB-read cutover switches.
# Default OFF. Enabling requires BRIDGE_DASH_DB_READ_ENABLE=1 and UTC date
# >= 2026-12-28 (end of the 2026-12-21..28 shadow window). Rollback wins with
# BRIDGE_DASH_DB_READ_DISABLED=1. DASH_DB_READ_NOW_DATE=YYYY-MM-DD overrides
# the date for the status CLI and the dash process (invalid -> fail closed).
#
# When the state dir exists this also reports on-disk applied/diff/timer
# evidence (marker, shadow ledger tail, collect log age, unit files).  That
# evidence is advisory unless --require-evidence is given: UNKNOWN is never a
# pass.  --no-evidence keeps the old switch-only output.
set -euo pipefail
requested_date="${DASH_DB_READ_NOW_DATE:-$(date -u +%F)}"
now_date=""
# Strictly validate YYYY-MM-DD and reject rolled-over dates (e.g. 2026-02-30)
# so malformed overrides fail closed exactly like DashDBReadNow on the Go side.
if [[ "$requested_date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  if canonical="$(date -u -d "$requested_date" +%F 2>/dev/null)" && [[ "$canonical" == "$requested_date" ]]; then
    now_date="$canonical"
  fi
fi
enabled="${BRIDGE_DASH_DB_READ_ENABLE:-0}"
disabled="${BRIDGE_DASH_DB_READ_DISABLED:-0}"
truthy() { case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in 1|true|yes|on) return 0;; *) return 1;; esac; }
state=default_off
if truthy "$disabled"; then
  state=rollback_disabled
elif truthy "$enabled"; then
  if [[ -z "$now_date" || "$now_date" < "2026-12-28" ]]; then state=shadow_window_until_2026-12-28; else state=enabled; fi
fi

require_enabled=0
require_evidence=0
evidence=1
evidence_explicit=0
evidence_dir="${BRIDGE_STATE_DIR:-${HOME:-}/.local/state/bridge}"
systemd_dir="${HOME:-}/.config/systemd/user"
cron_file=/etc/cron.d/bridge-collect-dash
collect_log=""
now_ms=""
while [ $# -gt 0 ]; do
  case "$1" in
    --require-enabled) require_enabled=1 ;;
    --require-evidence) require_evidence=1 ;;
    --no-evidence) evidence=0 ;;
    --evidence-dir) evidence_dir=${2:?--evidence-dir needs a directory}; evidence_explicit=1; shift ;;
    --evidence-dir=*) evidence_dir=${1#*=}; evidence_explicit=1 ;;
    --systemd-dir) systemd_dir=${2:?--systemd-dir needs a directory}; shift ;;
    --systemd-dir=*) systemd_dir=${1#*=} ;;
    --cron-file) cron_file=${2:?--cron-file needs a path}; shift ;;
    --cron-file=*) cron_file=${1#*=} ;;
    --collect-log) collect_log=${2:?--collect-log needs a path}; shift ;;
    --collect-log=*) collect_log=${1#*=} ;;
    --now-ms) now_ms=${2:?--now-ms needs milliseconds}; shift ;;
    --now-ms=*) now_ms=${1#*=} ;;
    -h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
  shift
done
printf 'state=%s date=%s enable=%s disabled=%s\n' "$state" "${now_date:-invalid}" "$enabled" "$disabled"

evidence_rc=0
if [ "$evidence" = 1 ] && { [ "$evidence_explicit" = 1 ] || [ -d "$evidence_dir" ] || [ "$require_evidence" = 1 ]; }; then
  here=$(cd "$(dirname "$0")" && pwd)
  args=(--state-dir "$evidence_dir" --cli-state "$state")
  [ -n "$collect_log" ] && args+=(--collect-log "$collect_log")
  [ -n "$systemd_dir" ] && args+=(--systemd-dir "$systemd_dir")
  [ -n "$cron_file" ] && args+=(--cron-file "$cron_file")
  [ -n "$now_ms" ] && args+=(--now-ms "$now_ms")
  python3 "$here/lib/dash_db_read_evidence.py" "${args[@]}" || evidence_rc=$?
  echo "evidence_rc=$evidence_rc"
fi

if [ "$require_enabled" = 1 ] && [ "$state" != enabled ]; then
  exit 1
fi
if [ "$require_evidence" = 1 ]; then
  if [ "$evidence" = 0 ]; then
    echo "EVIDENCE_STATUS=UNKNOWN (--no-evidence conflicts with --require-evidence)" >&2
    exit 2
  fi
  exit "$evidence_rc"
fi
