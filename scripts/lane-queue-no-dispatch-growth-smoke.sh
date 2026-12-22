#!/usr/bin/env bash
# Resident-owner smoke for production-shape lanes without dispatch_id.
#
# Production reconciler-owner lanes come from lane-inbox and often have no
# dispatch_id. Before this fixture's fix, materializeQueueBindings skipped
# those lanes: lane_bindings grew while lane_queue stayed at 0 and the deploy
# healthcheck failed closed with "lane_queue rows=0 (want >=1)".
#
# This starts the real resident entrypoint + bridge binary on an absent DB with
# a missing dispatch ledger / legacy lane-queue.db, then adds lanes across
# ticks and verifies:
#   1. lane 1 gets real lane_queue + lane_bindings rows (synthetic stable id);
#   2. healthcheck-reconciler-owner.sh turns healthy while the owner is live;
#   3. adding lane 2 grows lane_queue/lane_bindings on a later tick;
#   4. idle ticks are idempotent (no duplicate rows, no synthetic id feedback);
#   5. owner exits cleanly on SIGTERM with errors=0 tick logs.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/lane-queue-no-dispatch.XXXXXX")"
BIN="${BRIDGE_BIN:-$WORK/bridge}"
if [ ! -x "$BIN" ]; then
  (cd "$ROOT" && go build -o "$BIN" ./cmd/bridge)
fi

echo "fixture_work=$WORK"
echo "binary=$BIN"

python3 - "$ROOT" "$BIN" "$WORK" <<'PY'
from __future__ import annotations

import os
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

root = Path(sys.argv[1])
bin_path = Path(sys.argv[2])
work = Path(sys.argv[3])
home = work / "home"
transcripts = work / "transcripts"
inbox = work / "inbox"
db = work / "state/bridge.db"
for d in (home, transcripts, inbox):
    d.mkdir(parents=True, exist_ok=True)
if db.exists():
    sys.exit("FAIL: fixture db must start absent: %s" % db)


def write_inbox_start(lane_id: str) -> None:
    lane_dir = inbox / lane_id
    lane_dir.mkdir(parents=True, exist_ok=True)
    body = (
        '{"event_id":"evt-%s","external_id":"ext-%s","summary":"start %s",'
        '"branch":"fix/%s","model":"pi"}\n'
        % (lane_id, lane_id, lane_id, lane_id)
    )
    (lane_dir / "0001-start-20261222T000000Z.json").write_text(body, encoding="utf-8")


def env_for(once: str | None = None) -> dict[str, str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "BRIDGE_BIN": str(bin_path),
        "BRIDGE_RECONCILER_MODE": "shadow",
        "BRIDGE_RECONCILER_INTERVAL": "1s",
        "BRIDGE_RECONCILER_HEALTH_MAX_AGE": "3m",
        "BRIDGE_DB": str(db),
        "CODEG_ACP_TRANSCRIPTS": str(transcripts),
        "BRIDGE_LANE_INBOX": str(inbox),
        "BRIDGE_DISPATCH_LEDGER": str(work / "missing-dispatches.jsonl"),
        "BRIDGE_TASKS": str(work / "missing-tasks.jsonl"),
        "CODEG_DB": str(work / "missing-codeg.db"),
        "BRIDGE_LANE_QUEUE": str(work / "missing-lane-queue.db"),
        "BRIDGE_PLAN_PATH": "",
    }
    if once is not None:
        env["BRIDGE_RECONCILER_ONCE"] = once
    return env


def counts() -> dict[str, int] | None:
    if not db.exists():
        return None
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=5)
    try:
        tables = [
            "lanes", "lane_events", "lane_queue", "lane_bindings",
            "dynconc_ticks", "dynconc_state", "changes", "trains", "pipeline_events",
        ]
        return {t: con.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0] for t in tables}
    except sqlite3.Error:
        return None
    finally:
        con.close()


def queue_rows() -> list[tuple]:
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=5)
    try:
        return con.execute(
            "SELECT lane_id,dispatch_id,ticket_id,authority,state FROM lane_queue ORDER BY lane_id"
        ).fetchall()
    finally:
        con.close()


def lane_rows() -> list[tuple]:
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True, timeout=5)
    try:
        return con.execute(
            "SELECT lane_id,dispatch_id,ticket_id,state FROM lanes ORDER BY lane_id"
        ).fetchall()
    finally:
        con.close()


def wait_for(label: str, pred, timeout: float = 20.0) -> dict[str, int]:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        c = counts()
        if c is not None and pred(c):
            return c
        last = c
        time.sleep(0.2)
    raise RuntimeError("timeout waiting for %s; last_counts=%r" % (label, last))


def run_healthcheck(tag: str) -> None:
    hc = subprocess.run(
        [str(root / "deploy/docker/healthcheck-reconciler-owner.sh")],
        env=env_for(), capture_output=True, text=True, check=False,
    )
    print("healthcheck[%s]_rc=%d stderr=%s" % (tag, hc.returncode, hc.stderr.strip()))
    if hc.returncode != 0:
        raise RuntimeError("healthcheck %s failed rc=%d stderr=%s" % (tag, hc.returncode, hc.stderr.strip()))


write_inbox_start("lane-prodshape-1")
log_path = work / "owner-resident.log"
log_f = log_path.open("w", encoding="utf-8")
proc = subprocess.Popen(
    [str(root / "deploy/docker/entrypoint-reconciler-owner.sh")],
    env=env_for(), stdout=log_f, stderr=subprocess.STDOUT,
)
try:
    c1 = wait_for("lane 1 materialized", lambda c: c["lanes"] == 1 and c["lane_queue"] == 1 and c["lane_bindings"] == 1)
    # Wait for a complete tick that includes lane_queue before healthcheck.
    time.sleep(1.2)
    print("counts_after_lane1=%r" % (c1,))
    print("rows_queue_after_lane1=%r" % (queue_rows(),))
    if queue_rows() != [("lane-prodshape-1", "lane-snapshot:lane-prodshape-1", "lane-snapshot:lane-prodshape-1", "legacy_mirror", "dispatched")]:
        raise RuntimeError("unexpected lane 1 queue rows: %r" % (queue_rows(),))
    if lane_rows() != [("lane-prodshape-1", "", "", "running")]:
        raise RuntimeError("synthetic queue snapshot fed back into lanes: %r" % (lane_rows(),))
    run_healthcheck("lane1")

    write_inbox_start("lane-prodshape-2")
    c2 = wait_for("lane 2 growth", lambda c: c["lanes"] == 2 and c["lane_queue"] == 2 and c["lane_bindings"] == 2)
    print("counts_after_lane2=%r" % (c2,))
    print("rows_queue_after_lane2=%r" % (queue_rows(),))
    if [r[0] for r in queue_rows()] != ["lane-prodshape-1", "lane-prodshape-2"]:
        raise RuntimeError("lane_queue did not grow with lane 2: %r" % (queue_rows(),))
    run_healthcheck("lane2")

    # Let at least one extra tick run with no new lanes: rows must stay stable.
    tick_before = c2["dynconc_ticks"]
    wait_for("idle tick", lambda c: c["dynconc_ticks"] > tick_before and c["lane_queue"] == 2 and c["lane_bindings"] == 2)
    c3 = counts()
    print("counts_after_idle_tick=%r" % (c3,))
    if c3["lane_queue"] != 2 or c3["lane_bindings"] != 2:
        raise RuntimeError("idle tick duplicated rows: %r" % (c3,))
    if lane_rows() != [("lane-prodshape-1", "", "", "running"), ("lane-prodshape-2", "", "", "running")]:
        raise RuntimeError("synthetic queue snapshot fed back into lanes after lane2: %r" % (lane_rows(),))
finally:
    proc.send_signal(signal.SIGTERM)
    try:
        rc = proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        proc.kill()
        rc = proc.wait()
    log_f.close()
print("owner_sigterm_rc=%d" % rc)
log_text = log_path.read_text(encoding="utf-8")
print(log_text.strip())
if rc != 0:
    raise RuntimeError("resident owner did not exit cleanly on SIGTERM: rc=%d" % rc)
tick_lines = [line for line in log_text.splitlines() if "reconciler-owner shadow tick:" in line]
if len(tick_lines) < 2:
    raise RuntimeError("expected >=2 resident ticks, got %d" % len(tick_lines))
for line in tick_lines:
    if "errors=0" not in line or "mode=shadow" not in line:
        raise RuntimeError("bad tick log line: %s" % line)
print("RESULT=PASS lane_queue_no_dispatch_growth ticks=%d" % len(tick_lines))
PY
