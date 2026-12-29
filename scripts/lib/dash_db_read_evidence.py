#!/usr/bin/env python3
"""Read-only applied/diff/timer evidence for the dash DB-read canary.

The dash process is the only writer of the applied marker and the shadow
ledger, so this helper never starts dash, never writes the state dir and never
opens bridge.db.  It classifies what is on disk:

  PASS    applied=true marker + a fresh match ledger row + a fresh collect log
  FAIL    an explicit contradiction (malformed marker, applied=true while the
          CLI state is not enabled, a diff ledger row)
  UNKNOWN everything else (missing/stale evidence is not a pass)

Scheduler activation itself is reported separately: a fresh collect log proves
the timer/cron *effect* is running, not which mechanism fired it.  Without a
readable systemd/cron state that mechanism stays UNKNOWN.

Exit: 0 = PASS, 1 = FAIL, 2 = UNKNOWN.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

FRESH_S = 300
MARKER = "dash-db-read-applied.json"
LEDGER = "dash-db-read-shadow.jsonl"
POOLS = ("colab", "local")  # kaggle removed, not counted


def emit(key, value):
    print("evidence %s=%s" % (key, value))


def read_last_jsonl(path):
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        size = f.tell()
        f.seek(max(0, size - 65536))
        raw = f.read().decode("utf-8", "replace")
    for line in reversed(raw.splitlines()):
        line = line.strip()
        if not line:
            continue
        try:
            return json.loads(line)
        except Exception as exc:
            return {"_malformed": str(exc)}
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--state-dir", required=True)
    ap.add_argument("--cli-state", required=True)
    ap.add_argument("--collect-log", default="")
    ap.add_argument("--systemd-dir", default="")
    ap.add_argument("--cron-file", default="")
    ap.add_argument("--now-ms", type=int, default=0)
    args = ap.parse_args()

    now_ms = args.now_ms or int(time.time() * 1000)
    fails, applied_pass, diff_pass, timer_pass = [], False, False, False

    marker_path = os.path.join(args.state_dir, MARKER)
    if not os.path.exists(marker_path):
        emit("marker", "absent")
        emit("applied", "false")
    else:
        st = os.stat(marker_path)
        if st.st_mode & 0o077:
            emit("marker", "BAD_MODE_%04o" % (st.st_mode & 0o777))
            fails.append("marker mode must be 0600")
        else:
            try:
                obj = json.load(open(marker_path, encoding="utf-8"))
                if obj.get("version") != 1 or not isinstance(obj.get("applied"), bool) \
                        or not obj.get("reason") or int(obj.get("computed_at") or 0) <= 0:
                    raise ValueError("required field/version invalid")
            except Exception as exc:
                emit("marker", "MALFORMED")
                fails.append("marker malformed: %s" % exc)
            else:
                applied = bool(obj["applied"])
                emit("marker", "present")
                emit("applied", "true" if applied else "false")
                emit("marker_reason", obj["reason"])
                emit("marker_computed_at", obj["computed_at"])
                if applied:
                    if args.cli_state == "enabled":
                        applied_pass = True
                    else:
                        fails.append("marker applied=true but CLI state=%s (restart/review required)"
                                     % args.cli_state)
                else:
                    emit("applied_detail", "marker says false; UNKNOWN, not a pass")

    ledger_path = os.path.join(args.state_dir, LEDGER)
    if not os.path.exists(ledger_path) or os.path.getsize(ledger_path) == 0:
        emit("ledger", "absent")
    else:
        row = read_last_jsonl(ledger_path)
        if not row or "_malformed" in row:
            emit("ledger", "MALFORMED")
            fails.append("ledger last row is not JSON")
        else:
            status = str(row.get("status") or "UNKNOWN")
            ts = int(row.get("ts") or 0)
            age = max(0, (now_ms - ts) // 1000) if ts else -1
            pools = row.get("pools") or {}
            emit("ledger", "present")
            emit("ledger_status", status)
            emit("ledger_age_s", age if age >= 0 else "UNKNOWN")
            emit("ledger_pools", ",".join("%s:%s" % (k, pools.get(k, "missing")) for k in POOLS))
            if status == "diff" or any(pools.get(k) == "diff" for k in POOLS):
                fails.append("shadow ledger reports diff")
            elif age >= 0 and age <= FRESH_S and pools.get("local") == "match" \
                    and pools.get("colab") in ("match", "UNKNOWN"):
                # colab ensure off: UNKNOWN visible, not blocking; local strict
                diff_pass = True

    log = args.collect_log
    if not log:
        log = os.path.join(args.state_dir, "collect-dash.cron.log")
    if not os.path.exists(log):
        emit("timer", "UNKNOWN")
        emit("timer_detail", "collect log absent")
    else:
        age = max(0, int((now_ms - os.stat(log).st_mtime * 1000) // 1000))
        emit("timer_age_s", age)
        if age <= FRESH_S:
            emit("timer", "running_effect_observed")
            timer_pass = True
        else:
            emit("timer", "UNKNOWN")
            emit("timer_detail", "collect log stale")

    if args.systemd_dir:
        timer = os.path.join(args.systemd_dir, "bridge-collect-dash.timer")
        service = os.path.join(args.systemd_dir, "bridge-collect-dash.service")
        emit("systemd_units", "timer=%s service=%s" % (
            "present" if os.path.exists(timer) else "absent",
            "present" if os.path.exists(service) else "absent"))
        if shutil.which("systemctl") and os.path.exists(timer):
            try:
                out = subprocess.run(["systemctl", "--user", "is-active", "bridge-collect-dash.timer"],
                                     capture_output=True, text=True, timeout=5)
                state = (out.stdout or out.stderr).strip().splitlines()[0] if (out.stdout or out.stderr).strip() else "UNKNOWN"
                emit("systemd_active", state)
            except Exception as exc:
                emit("systemd_active", "UNKNOWN")
                emit("systemd_detail", str(exc))
        else:
            emit("systemd_active", "UNKNOWN")

    if args.cron_file:
        if os.path.exists(args.cron_file):
            emit("cron_installed", "present")
        else:
            emit("cron_installed", "absent_or_unreadable")

    if fails:
        for f in fails:
            emit("FAIL", f)
        print("EVIDENCE_STATUS=FAIL")
        return 1
    if applied_pass and diff_pass and timer_pass:
        print("EVIDENCE_STATUS=PASS")
        return 0
    print("EVIDENCE_STATUS=UNKNOWN")
    return 2


if __name__ == "__main__":
    sys.exit(main())
