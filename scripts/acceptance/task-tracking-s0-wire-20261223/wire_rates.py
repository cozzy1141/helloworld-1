#!/usr/bin/env python3
"""S0 task-tracking three-rate wiring acceptance (fail-first, one slice).

This slice wires the settled three-rate definitions
(``scripts/acceptance/task-tracking-s0-rates-20261223/three_rates.py``) into
the existing append-only event ledger:

  writer  bridge task-rates wire  (internal/taskrates.Write -> AppendEvent)
  reader  bridge task-rates read  (internal/taskrates.ReadLatest -> QueryEvents)
  reconcile                       (internal/taskrates.Reconcile, same batch)

The identity of an observation is its ``dedupe_key`` in the existing
``events`` table.  A replay must append zero rows.  A rate is either a real row
with a positive denominator or an explicit ``UNKNOWN`` with a reason and
``rate=null`` -- never a vacuous 0%.

It deliberately does not create a second rate table and does not write the S1
task tables (``tasks``/``task_events``/``task_observations``/shadow views).

Usage:
  wire_rates.py --self-test              # red before writer, green after, UNKNOWN stays UNKNOWN
  wire_rates.py --target                 # target fixture only (expect PASS)
  wire_rates.py --db PATH [--bin PATH]    # copy a real DB, check red + wire on the copy
  wire_rates.py --red                    # pre-writer state only (expect FAIL)

Exit codes: 0 expectation met, 1 check failed, 2 setup failure.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
RATES_DIR = ROOT / "scripts" / "acceptance" / "task-tracking-s0-rates-20261223"
S1_TABLES = (
    "tasks", "task_events", "task_observations", "task_shadow_diff",
    "task_shadow_exit", "lane_events", "lane_queue", "lanes", "dispatches",
    "sessions", "lane_inbox",
)

CHECKS: list[dict] = []
JSON_MODE = False


def record(status: str, check_id: str, detail: str) -> None:
    if not JSON_MODE:
        print(f"{status:<5} {check_id:<44} {detail}", flush=True)
    CHECKS.append({"status": status, "id": check_id, "detail": detail})


def ok(check_id: str, detail: str) -> None:
    record("PASS", check_id, detail)


def fail(check_id: str, detail: str) -> None:
    record("FAIL", check_id, detail)


def info(check_id: str, detail: str) -> None:
    record("INFO", check_id, detail)


def reset() -> None:
    CHECKS.clear()


def summary() -> tuple[int, int, int, str, int]:
    passed = sum(1 for c in CHECKS if c["status"] == "PASS")
    failed = sum(1 for c in CHECKS if c["status"] == "FAIL")
    unknown = sum(1 for c in CHECKS if c["status"] == "UNKNOWN")
    overall = "PASS" if failed == 0 and unknown == 0 else "FAIL"
    return passed, failed, unknown, overall, (0 if overall == "PASS" else 1)


def summary_line(label: str = "") -> tuple[str, int]:
    p, f, u, overall, rc = summary()
    prefix = (label + " ") if label else ""
    line = f"{prefix}SUMMARY pass={p} fail={f} unknown={u} overall={overall} rc={rc}"
    print(line, file=sys.stderr if JSON_MODE else sys.stdout, flush=True)
    return overall, rc


def run(cmd: list[str], *, cwd: Path | None = None, timeout: float = 900.0):
    try:
        p = subprocess.run(
            cmd, cwd=str(cwd) if cwd else None, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            timeout=timeout,
        )
        return p.returncode, p.stdout, p.stderr
    except FileNotFoundError as exc:
        return 127, "", str(exc)
    except subprocess.TimeoutExpired as exc:
        return 124, exc.stdout or "", f"timeout after {timeout:g}s"


def load_rates():
    spec = importlib.util.spec_from_file_location("task_tracking_s0_rates", RATES_DIR / "three_rates.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


def connect(db: Path, readonly: bool) -> sqlite3.Connection:
    if readonly:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    else:
        con = sqlite3.connect(str(db))
    con.row_factory = sqlite3.Row
    return con


# ---------------------------------------------------------------- rate input

def fingerprint(name: str, ids: list[str], num: int, den: int) -> str:
    h = hashlib.sha256()
    h.update(name.encode())
    h.update(b"\0")
    for ident in sorted(ids):
        h.update(ident.encode())
        h.update(b"\0")
    h.update(f"{num}:{den}".encode())
    return h.hexdigest()[:16]


def observation(name: str, ids: list[str], num: int, den: int, window_ms: int,
                now_ms: int, unknown_reason: str) -> dict:
    if den > 0:
        status, rate, reason = "OK", num / den, ""
    else:
        status, rate, reason = "UNKNOWN", None, unknown_reason
    return {
        "rate_name": name, "window_ms": window_ms, "observed_at_ms": now_ms,
        "numerator": num, "denominator": den, "status": status,
        "unknown_reason": reason, "rate": rate,
        "source_fingerprint": fingerprint(name, ids, num, den),
    }


def observations(tr, con: sqlite3.Connection, now_ms: int, grace_ms: int) -> list[dict]:
    spawn = tr.spawn_rows(con, now_ms, grace_ms)
    skip = tr.skip_rows(con, now_ms, grace_ms)
    spawn_fail = tr.spawn_failure_rows(con, now_ms, tr.SPAWN_FAIL_WINDOW_MS)
    orphan = sum(1 for s in spawn if s["orphan"])
    no_follow = sum(1 for s in skip if s["no_followup"])
    failed = sum(1 for d in spawn_fail if d["failed"])
    return [
        observation("orphan", [s["ticket_id"] for s in spawn], orphan, len(spawn),
                    grace_ms, now_ms, "no_spawn_attempts"),
        observation("skip_no_followup", [s["ticket_id"] for s in skip], no_follow, len(skip),
                    grace_ms, now_ms, "no_skipped_tickets"),
        observation("spawn_failure", [d["dispatch_id"] for d in spawn_fail], failed,
                    len(spawn_fail), tr.SPAWN_FAIL_WINDOW_MS, now_ms, "no_started_dispatches"),
    ]


# ------------------------------------------------------------------ DB setup

def migrate(bin_path: Path, db: Path) -> tuple[int, str]:
    rc, out, err = run([str(bin_path), "db", "migrate", "-db", str(db)], timeout=120)
    if rc != 0:
        return rc, (err or out).strip()[:400]
    return 0, ""


def seed(tr, db: Path, now_ms: int, target: bool) -> None:
    con = connect(db, readonly=False)
    try:
        tr.seed(con, now_ms, target=target)
        con.commit()
    finally:
        con.close()


def protected_counts(con: sqlite3.Connection) -> dict[str, str]:
    out: dict[str, str] = {}
    names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view')")}
    for name in S1_TABLES:
        if name in names:
            out[name] = str(con.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0])
        else:
            out[name] = "absent"
    return out


def rate_events(con: sqlite3.Connection) -> list[sqlite3.Row]:
    return con.execute(
        "SELECT seq,kind,dedupe_key,payload_json FROM events WHERE kind='task.rate.observed' ORDER BY seq"
    ).fetchall()


# --------------------------------------------------------------- CLI helpers

def cli(bin_path: Path, *args: str, timeout: float = 300.0):
    return run([str(bin_path), *args], timeout=timeout)


def cli_json(bin_path: Path, *args: str):
    rc, out, err = cli(bin_path, *args)
    try:
        data = json.loads(out) if out.strip() else None
    except json.JSONDecodeError:
        data = None
    return rc, data, out, err


def write_observations(path: Path, obs: list[dict]) -> None:
    path.write_text(json.dumps(obs, ensure_ascii=False), encoding="utf-8")


# ------------------------------------------------------------------- phases

def phase_pre(bin_path: Path, db: Path) -> int:
    """The current shape: no writer has emitted rate observations yet."""
    reset()
    rc, rows, out, err = cli_json(bin_path, "task-rates", "read", "-db", str(db), "-json")
    if rc != 0:
        fail("wire.reader", f"read rc={rc} err={(err or out).strip()[:300]}")
    elif not rows:
        fail("wire.reader", "no rate observations before writer (fail-first red state)")
    else:
        ok("wire.reader", f"pre-existing rate rows={len(rows)}")
    _, rc_out = summary_line("PRE")
    return rc_out


def phase_wire(bin_path: Path, db: Path, obs: list[dict], obs_path: Path,
               expect_unknown: bool = False) -> int:
    reset()
    con = connect(db, readonly=True)
    try:
        before = protected_counts(con)
        before_rate_rows = len(rate_events(con))
    finally:
        con.close()
    write_observations(obs_path, obs)

    rc, data, out, err = cli_json(bin_path, "task-rates", "wire", "-db", str(db),
                                  "-rates-json", str(obs_path), "-json")
    if rc != 0 or not isinstance(data, dict):
        fail("wire.cli", f"rc={rc} err={(err or out).strip()[:400]}")
    else:
        for c in data.get("checks", []):
            record(c.get("status", "FAIL"), c.get("id", "wire.unknown"), c.get("detail", ""))
        info("wire.counts", "ledger %s->%s written=%s replay_new=%s after_replay=%s" % (
            data.get("before"), data.get("after_write"), data.get("written"),
            data.get("replay_new"), data.get("after_replay")))

    # Independent reader check (do not trust the writer's own summary).
    rc, latest, out, err = cli_json(bin_path, "task-rates", "read", "-db", str(db), "-json")
    if rc != 0 or latest is None:
        fail("wire.reader_independent", f"rc={rc} err={(err or out).strip()[:300]}")
        latest = []
    by_rate = {row.get("rate_name"): row for row in latest}
    diffs = []
    for o in obs:
        got = by_rate.get(o["rate_name"])
        if got is None:
            diffs.append(f"{o['rate_name']}:missing")
        elif got.get("status") != o["status"]:
            diffs.append(f"{o['rate_name']}:status")
        elif o["status"] == "UNKNOWN":
            if got.get("rate") is not None or not got.get("unknown_reason"):
                diffs.append(f"{o['rate_name']}:unknown_not_explicit")
        elif (got.get("numerator"), got.get("denominator")) != (o["numerator"], o["denominator"]):
            diffs.append(f"{o['rate_name']}:counts")
        elif got.get("rate") is None or abs(float(got["rate"]) - float(o["rate"])) > 1e-9:
            diffs.append(f"{o['rate_name']}:rate")
    if diffs:
        fail("wire.reconcile_independent", f"diffs={diffs}")
    else:
        ok("wire.reconcile_independent", f"reader matches all {len(obs)} observations")

    if expect_unknown:
        bad = [row.get("rate_name") for row in latest
               if row.get("status") == "UNKNOWN" and (row.get("rate") is not None or not row.get("unknown_reason"))]
        if bad:
            fail("wire.unknown_not_zero", f"UNKNOWN rendered with rate/reason missing: {bad}")
        else:
            ok("wire.unknown_not_zero", "UNKNOWN rows keep rate=null and a reason (never 0%)")

    # Replay through the same writer: dedupe_key must make it a no-op.
    rc, wr, out, err = cli_json(bin_path, "task-rates", "write", "-db", str(db),
                                "-rates-json", str(obs_path), "-json")
    if rc != 0 or not isinstance(wr, dict):
        fail("wire.dedup_independent", f"replay rc={rc} err={(err or out).strip()[:300]}")
    elif wr.get("new") != 0:
        fail("wire.dedup_independent", f"replay appended new={wr.get('new')} (dedupe_key not idempotent)")
    else:
        ok("wire.dedup_independent", f"replay new=0 ledger stays {wr.get('after')}")

    con = connect(db, readonly=True)
    try:
        after = protected_counts(con)
        rows = rate_events(con)
    finally:
        con.close()
    changed = {k: (before.get(k), after.get(k)) for k in before if before.get(k) != after.get(k)}
    if changed:
        fail("wire.no_s1_write", f"protected tables changed: {changed}")
    else:
        ok("wire.no_s1_write", f"{len(before)} S1/source tables unchanged")
    bad_keys = [r["dedupe_key"] for r in rows if not str(r["dedupe_key"] or "").startswith("task-rate:")]
    if bad_keys:
        fail("wire.dedupe_namespace", f"non task-rate keys: {bad_keys[:5]}")
    else:
        ok("wire.dedupe_namespace", f"rate rows={len(rows)} all task-rate: (no S1 task: namespace)")

    _, rc_out = summary_line("WIRE")
    return rc_out


def phase_unknown(tr, bin_path: Path, db: Path, now_ms: int, grace_ms: int,
                  obs_path: Path) -> int:
    con = connect(db, readonly=True)
    try:
        obs = observations(tr, con, now_ms, grace_ms)
    finally:
        con.close()
    if not all(o["status"] == "UNKNOWN" for o in obs):
        reset()
        fail("wire.unknown_fixture", "empty DB produced a non-UNKNOWN rate")
        _, rc = summary_line("UNKNOWN")
        return rc
    rc = phase_wire(bin_path, db, obs, obs_path, expect_unknown=True)
    return rc


def scenario(tr, bin_path: Path, tmp: Path, name: str, now_ms: int, grace_ms: int,
             *, target: bool | None, self_test: bool) -> tuple[int, int]:
    db = tmp / name / "bridge.db"
    db.parent.mkdir(parents=True, exist_ok=True)
    rc, err = migrate(bin_path, db)
    if rc != 0:
        reset()
        fail("setup.migrate", f"rc={rc} err={err}")
        _, rc_out = summary_line(name.upper())
        return 1, 1
    if target is not None:
        seed(tr, db, now_ms, target)
    con = connect(db, readonly=True)
    try:
        obs = observations(tr, con, now_ms, grace_ms)
    finally:
        con.close()
    for o in obs:
        info(f"source.{o['rate_name']}", "%s %s/%s rate=%s reason=%s" % (
            o["status"], o["numerator"], o["denominator"], o["rate"], o["unknown_reason"] or "-"))

    obs_path = tmp / f"{name}-rates.json"
    pre_rc = phase_pre(bin_path, db)
    if name == "empty":
        wire_rc = phase_unknown(tr, bin_path, db, now_ms, grace_ms, obs_path)
    else:
        wire_rc = phase_wire(bin_path, db, obs, obs_path)
    if not self_test:
        return pre_rc, wire_rc
    return pre_rc, wire_rc


# --------------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--db", default="", help="existing unified DB (copied before any write)")
    ap.add_argument("--bin", default="", help="prebuilt bridge binary")
    ap.add_argument("--target", action="store_true", help="target fixture only (expect PASS)")
    ap.add_argument("--self-test", action="store_true", help="red->green->UNKNOWN self-test")
    ap.add_argument("--red", action="store_true", help="pre-writer state only (expect FAIL)")
    ap.add_argument("--grace", type=float, default=15 * 60, help="grace seconds")
    ap.add_argument("--now-ms", type=int, default=0, help="fixed clock")
    ap.add_argument("--keep-tmp", action="store_true")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    global JSON_MODE
    JSON_MODE = args.json
    now = args.now_ms or int(time.time() * 1000)
    grace_ms = int(args.grace * 1000)
    tr = load_rates()
    tmp = Path(tempfile.mkdtemp(prefix="task-tracking-s0-wire-"))
    try:
        bin_path = Path(args.bin) if args.bin else tmp / "bridge"
        if not args.bin:
            rc, out, err = run(["go", "build", "-o", str(bin_path), "./cmd/bridge"], cwd=ROOT, timeout=600)
            if rc != 0:
                reset()
                fail("setup.build", f"rc={rc} err={(err or out).strip()[:400]}")
                summary_line()
                return 2
        if not bin_path.is_file():
            reset()
            fail("setup.binary", f"missing {bin_path}")
            summary_line()
            return 2

        if args.db:
            src = Path(args.db)
            if not src.is_file():
                reset()
                fail("db.open", f"missing {src}")
                summary_line()
                return 1
            db = tmp / "db-copy" / "bridge.db"
            db.parent.mkdir(parents=True, exist_ok=True)
            src_con, dst_con = connect(src, True), sqlite3.connect(str(db))
            try:
                src_con.backup(dst_con)
            finally:
                dst_con.close()
                src_con.close()
            before_hash = hashlib.sha256(src.read_bytes()).hexdigest()
            con = connect(db, readonly=True)
            try:
                obs = observations(tr, con, now, grace_ms)
            finally:
                con.close()
            for o in obs:
                info(f"source.{o['rate_name']}", "%s %s/%s rate=%s reason=%s" % (
                    o["status"], o["numerator"], o["denominator"], o["rate"], o["unknown_reason"] or "-"))
            obs_path = tmp / "db-rates.json"
            pre_rc = phase_pre(bin_path, db)
            wire_rc = phase_wire(bin_path, db, obs, obs_path, expect_unknown=all(o["status"] == "UNKNOWN" for o in obs))
            after_hash = hashlib.sha256(src.read_bytes()).hexdigest()
            if before_hash == after_hash:
                ok("db.original_untouched", f"sha256={before_hash[:16]} unchanged")
            else:
                fail("db.original_untouched", "source DB changed")
            overall, rc = summary_line("DB")
            return 0 if wire_rc == 0 and before_hash == after_hash else 1

        if args.red:
            db = tmp / "red" / "bridge.db"
            db.parent.mkdir(parents=True, exist_ok=True)
            rc, err = migrate(bin_path, db)
            if rc != 0:
                reset()
                fail("setup.migrate", f"rc={rc} err={err}")
                summary_line("RED")
                return 2
            seed(tr, db, now, target=False)
            pre_rc = phase_pre(bin_path, db)
            return 0 if pre_rc == 1 else 1

        if args.target:
            _, wire_rc = scenario(tr, bin_path, tmp, "target", now, grace_ms, target=True, self_test=False)
            return wire_rc

        # default / --self-test: current bad shape, target shape, empty UNKNOWN.
        results = {}
        for name, target in (("current", False), ("target", True), ("empty", None)):
            pre_rc, wire_rc = scenario(tr, bin_path, tmp, name, now, grace_ms, target=target, self_test=True)
            results[name] = (pre_rc, wire_rc)
        red_ok = results["current"][0] == 1 and results["target"][0] == 1
        green_ok = results["current"][1] == 0 and results["target"][1] == 0 and results["empty"][1] == 0
        line = ("SELF-TEST red_rc=%d/%d green_rc=%d/%d/%d RESULT=%s rc=%d" % (
            results["current"][0], results["target"][0],
            results["current"][1], results["target"][1], results["empty"][1],
            "PASS" if red_ok and green_ok else "FAIL", 0 if red_ok and green_ok else 1))
        print(line, flush=True)
        return 0 if red_ok and green_ok else 1
    finally:
        if args.keep_tmp:
            print(f"TMP {tmp}", file=sys.stderr, flush=True)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
