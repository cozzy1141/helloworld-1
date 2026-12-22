#!/usr/bin/env python3
"""Task tracking integration S0 acceptance (fail-first, contract-first).

The design is frozen; this script is the executable S0 contract for the later
implementation, not an implementation. It checks the *current production
shape* (bridge.db v15) against the frozen task-tracking contract and must FAIL
while `task_events` / claim semantics / the unified lifecycle are absent.

Frozen contract asserted (task book PLAN69, S0 slice):
  * tasks.state is one of queued, claimed, running, settled, merged, deployed,
    canary, done (DB-enforced);
  * an append-only task_events journal exists (UPDATE/DELETE blocked);
  * a claim has token+owner+expiry+epoch, a unique active-claim index and a
    running-requires-claim guard (double-run protection);
  * a long-stop SLA deadline column is indexed;
  * a task-tracking migration identity is registered above the legacy
    high-water (never reusing a numeric version).

PASS_TO_PASS surfaces are checked separately and must stay green: real row
counts in the existing unified tables (including legacy tasks rows), the real
`bridge db` open/migrate path, the real acp-remote spawn entrypoint, and the
real lane_notify writer (internal/laneinbox).

Usage:
  acceptance.py --self-test          # current shape must FAIL, target fixture PASS
  acceptance.py --db /path/bridge.db # read-only production check (current => rc 1)

Exit codes: 0 checks pass (or self-test expectations met), 1 at least one FAIL,
2 setup/build failure.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_ROOT = HERE.parents[2]
FIXTURES = HERE / "fixtures"

STATES = ["queued", "claimed", "running", "settled", "merged", "deployed", "canary", "done"]
F2P_IDS = [
    "task.lifecycle.states",
    "task.events.table",
    "task.events.append_only",
    "task.claim.columns",
    "task.claim.unique",
    "task.claim.running_guard",
    "task.sla.deadline",
    "task.migration.registered",
]
SEED_TABLES = [
    "tasks", "lane_queue", "lane_events", "events", "pipeline_events",
    "lane_bindings", "relay_agents", "changes", "trains", "train_changes",
]

RESULTS: list[tuple[str, str, str]] = []


def record(status: str, check_id: str, detail: str) -> None:
    print(f"{status:<5} {check_id:<38} {detail}", flush=True)
    RESULTS.append((status, check_id, detail))


def ok(check_id: str, detail: str) -> None:
    record("PASS", check_id, detail)


def fail(check_id: str, detail: str) -> None:
    record("FAIL", check_id, detail)


def skip(check_id: str, detail: str) -> None:
    record("SKIP", check_id, detail)


def info(check_id: str, detail: str) -> None:
    record("INFO", check_id, detail)


def reset() -> None:
    RESULTS.clear()


def summary() -> tuple[int, int, int, str, int]:
    passed = sum(1 for s, _, _ in RESULTS if s == "PASS")
    failed = sum(1 for s, _, _ in RESULTS if s == "FAIL")
    skipped = sum(1 for s, _, _ in RESULTS if s == "SKIP")
    overall = "PASS" if failed == 0 else "FAIL"
    return passed, failed, skipped, overall, (0 if failed == 0 else 1)


def run(cmd: list[str], *, cwd: Path | None = None, timeout: float = 900.0,
        env: dict[str, str] | None = None) -> tuple[int, str, str]:
    try:
        p = subprocess.run(
            cmd, cwd=str(cwd) if cwd else None, env=env,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, timeout=timeout,
        )
        return p.returncode, p.stdout, p.stderr
    except FileNotFoundError as exc:
        return 127, "", str(exc)
    except subprocess.TimeoutExpired as exc:
        return 124, exc.stdout or "", f"timeout after {timeout:g}s"


# ---------------------------------------------------------------- DB helpers

def connect(path: Path, writable: bool = False) -> sqlite3.Connection:
    if writable:
        return sqlite3.connect(str(path))
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True)


def table_sql(con: sqlite3.Connection, name: str) -> str:
    row = con.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone()
    return (row[0] or "") if row else ""


def columns(con: sqlite3.Connection, table: str) -> list[str]:
    return [r[1] for r in con.execute(f"PRAGMA table_info({table})").fetchall()]


def triggers(con: sqlite3.Connection, table: str) -> list[tuple[str, str]]:
    return con.execute(
        "SELECT name, COALESCE(sql,'') FROM sqlite_master "
        "WHERE type='trigger' AND tbl_name=? ORDER BY name", (table,)
    ).fetchall()


def indexes(con: sqlite3.Connection, table: str) -> list[tuple[str, bool, list[str]]]:
    out = []
    for row in con.execute(f"PRAGMA index_list({table})").fetchall():
        name, unique = row[1], bool(row[2])
        cols = [r[2] for r in con.execute(f"PRAGMA index_info({name})").fetchall()]
        out.append((name, unique, cols))
    return out


def match_any(patterns: list[str], names: list[str]) -> list[str]:
    return [p for p in patterns if any(re.search(p, n, re.I) for n in names)]


# ------------------------------------------------------------ F2P contract

def check_f2p(con: sqlite3.Connection) -> None:
    tables = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table'").fetchall()]

    # 1. unified lifecycle states
    tsql = table_sql(con, "tasks")
    state_vals: set[str] = set()
    for block in re.findall(r"CHECK\s*\(\s*state\s+IN\s*\(([^)]*)\)", tsql, re.I | re.S):
        state_vals.update(re.findall(r"'([^']+)'", block))
    missing = [s for s in STATES if s not in state_vals]
    if tsql and not missing:
        ok("task.lifecycle.states", f"tasks.state covers all 8 frozen states: {STATES}")
    else:
        fail("task.lifecycle.states",
             f"tasks table {'missing' if not tsql else 'state CHECK incomplete'}: "
             f"missing={missing} observed={sorted(state_vals) or 'NO state CHECK'}")

    # 2. task_events journal shape
    ev_cols = columns(con, "task_events") if "task_events" in tables else []
    wanted = {
        "event id": r"^(event_id|id|seq)$",
        "task id": r"(task_id|lane_id|trace_id)",
        "kind": r"^kind$",
        "from state": r"^from_state$",
        "to state": r"^to_state$",
        "created at": r"(created_at|at_ms|ts|timestamp)",
    }
    if ev_cols:
        absent = [k for k, pat in wanted.items()
                  if not any(re.search(pat, c, re.I) for c in ev_cols)]
        if absent:
            fail("task.events.table", f"task_events columns={ev_cols} missing={absent}")
        else:
            ok("task.events.table", f"task_events columns={ev_cols}")
    else:
        fail("task.events.table", "task_events table MISSING (append-only task journal)")

    # 3. task_events append-only (UPDATE and DELETE blocked)
    trig = triggers(con, "task_events") if ev_cols else []
    blocked = set()
    for name, sql in trig:
        low = sql.lower()
        if not any(w in low for w in ("raise", "abort", "append-only", "append only")):
            continue
        if re.search(r"\bbefore\s+update\b|\bafter\s+update\b", low):
            blocked.add("UPDATE")
        if re.search(r"\bbefore\s+delete\b|\bafter\s+delete\b", low):
            blocked.add("DELETE")
    if {"UPDATE", "DELETE"} <= blocked:
        ok("task.events.append_only", f"triggers={[n for n, _ in trig]} block UPDATE+DELETE")
    else:
        fail("task.events.append_only",
             f"task_events append-only triggers missing: blocked={sorted(blocked)} "
             f"triggers={[n for n, _ in trig]}")

    # 4. claim columns: token + owner + expiry + epoch
    task_cols = columns(con, "tasks")
    claim = {
        "token": r"claim.*(token|hash)|(token|hash).*claim",
        "owner": r"claim.*(owner|by|holder|instance)|(owner|holder).*claim",
        "expires": r"claim.*(expire|expiry|ttl|lease)|(expire|lease).*claim",
        "epoch": r"(^|_)epoch$|fenc",
    }
    absent = [k for k, pat in claim.items()
              if not any(re.search(pat, c, re.I) for c in task_cols)]
    if task_cols and not absent:
        ok("task.claim.columns", f"tasks claim columns={[c for c in task_cols if re.search('claim|epoch', c, re.I)]}")
    else:
        fail("task.claim.columns", f"tasks columns={task_cols} missing claim parts={absent}")

    # 5. unique active-claim index (double-run protection at DB level)
    token_pat = claim["token"]
    unique_claim = []
    for name, unique, cols in indexes(con, "tasks"):
        if unique and any(re.search(token_pat, c, re.I) for c in cols):
            unique_claim.append((name, cols))
    if unique_claim:
        ok("task.claim.unique", f"unique claim indexes={unique_claim}")
    else:
        fail("task.claim.unique", "no UNIQUE index covering a claim token column on tasks")

    # 6. running requires a claim (CHECK or trigger)
    guard_texts = [("tasks", tsql)] + [(f"trigger:{n}", s) for n, s in triggers(con, "tasks")]
    guard = [n for n, s in guard_texts
             if re.search(r"running", s, re.I) and re.search(r"claim", s, re.I)]
    if guard:
        ok("task.claim.running_guard", f"running/claim guard in {guard}")
    else:
        fail("task.claim.running_guard", "no CHECK/trigger ties state='running' to a claim")

    # 7. long-stop SLA deadline, indexed
    sla_cols = [c for c in task_cols if re.search(r"sla|deadline|long_stop", c, re.I)]
    sla_indexed = [c for c in sla_cols
                   if any(c in cols for _, _, cols in indexes(con, "tasks"))]
    if sla_cols and sla_indexed:
        ok("task.sla.deadline", f"sla columns={sla_cols} indexed={sla_indexed}")
    else:
        fail("task.sla.deadline",
             f"sla/deadline columns={sla_cols or 'MISSING'} indexed={sla_indexed or 'NONE'}")

    # 8. migration identity registered above the legacy high-water
    rows = con.execute("SELECT version, name FROM schema_migrations ORDER BY version").fetchall()
    max_version = max((r[0] for r in rows), default=0)
    task_rows = [(v, n) for v, n in rows if "task" in (n or "").lower()]
    if not task_rows:
        fail("task.migration.registered",
             f"no task-tracking migration in schema_migrations (max={max_version})")
    elif any(v <= 13 for v, _ in task_rows):
        fail("task.migration.registered",
             f"task migration reuses legacy version: {task_rows} (legacy high-water=13)")
    else:
        ok("task.migration.registered", f"task migrations={task_rows} max={max_version}")


# ------------------------------------------------------------- P2P checks

def check_p2p_db(con: sqlite3.Connection, db: Path, *, bin_path: Path | None,
                 seeded_counts: dict[str, int] | None,
                 seeded_task_row: tuple | None,
                 stat_before: dict[str, tuple[int, int]] | None) -> None:
    # Real bridge DB open/health path.
    if bin_path and bin_path.is_file():
        rc, out, err = run([str(bin_path), "db", "health", "-db", str(db), "-json"], timeout=120)
        parsed = None
        try:
            parsed = json.loads(out)
        except Exception:
            pass
        health = (parsed or {}).get("health", {}) if isinstance(parsed, dict) else {}
        if rc == 0 and health.get("status") == "ok" and \
                health.get("schema_version") == health.get("binary_schema_version"):
            ok("p2p.db.health",
               f"bridge db health rc=0 schema={health.get('schema_version')} "
               f"binary={health.get('binary_schema_version')} status=ok")
        else:
            fail("p2p.db.health", f"rc={rc} health={health!r} err={err.strip()[:160]!r}")
    else:
        version = con.execute("SELECT COALESCE(MAX(version),0) FROM schema_migrations").fetchone()[0]
        ok("p2p.db.open", f"schema_migrations max={version} readable (no --bin for health)")

    counts: dict[str, int] = {}
    for t in SEED_TABLES:
        try:
            counts[t] = con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        except sqlite3.Error as exc:
            counts[t] = -1
            info(f"p2p.rowcounts.{t}", f"table unavailable: {exc}")
    if seeded_counts is not None:
        bad = {t: (seeded_counts[t], counts.get(t)) for t in seeded_counts
               if counts.get(t) != seeded_counts[t]}
        if bad:
            fail("p2p.rowcounts.preserved", f"row counts changed: {bad}")
        else:
            ok("p2p.rowcounts.preserved",
               f"all {len(seeded_counts)} seeded tables kept exact counts: "
               f"{ {t: counts[t] for t in seeded_counts} }")
    else:
        ok("p2p.rowcounts.readable", f"counts={counts}")

    if seeded_task_row is not None:
        got = con.execute(
            "SELECT trace_id, state, started_at, updated_at FROM tasks "
            "WHERE trace_id=? ORDER BY trace_id", (seeded_task_row[0],)
        ).fetchall()
        if got == [seeded_task_row]:
            ok("p2p.legacy_tasks.preserved", f"legacy tasks row unchanged: {got[0]}")
        else:
            fail("p2p.legacy_tasks.preserved", f"expected {[seeded_task_row]} got {got}")

    if stat_before is not None:
        after = {p: file_stat(Path(p)) for p in stat_before}
        changed = {p: (stat_before[p], after[p]) for p in stat_before if after[p] != stat_before[p]}
        if changed:
            fail("p2p.readonly.no_mutation", f"DB/WAL size or mtime changed: {changed}")
        else:
            ok("p2p.readonly.no_mutation",
               f"DB/WAL unchanged {sorted(stat_before)} (SQLite -shm scratch excluded)")


def file_stat(path: Path) -> tuple[int, int]:
    try:
        st = path.stat()
        return st.st_size, st.st_mtime_ns
    except FileNotFoundError:
        return -1, -1


def check_migrate_idempotent(db: Path, bin_path: Path,
                             before: list[tuple[int, str]]) -> None:
    rc, out, err = run([str(bin_path), "db", "migrate", "-db", str(db), "-json"], timeout=180)
    con = connect(db)
    after = con.execute("SELECT version, name FROM schema_migrations ORDER BY version").fetchall()
    con.close()
    if rc == 0 and after == before:
        ok("p2p.db.migrate_idempotent",
           f"second migrate rc=0, {len(after)} migration rows unchanged")
    else:
        fail("p2p.db.migrate_idempotent",
             f"rc={rc} rows_before={len(before)} rows_after={len(after)} err={err.strip()[:160]!r}")


def check_spawn(acp_bin: Path | None) -> None:
    if not acp_bin or not acp_bin.is_file():
        skip("p2p.spawn.entrypoint", "no acp-remote binary supplied")
        return
    rc, out, err = run([str(acp_bin), "-h"], timeout=120)
    if rc == 0:
        first = (out or err).strip().splitlines()[0] if (out or err).strip() else ""
        ok("p2p.spawn.entrypoint", f"real acp-remote startup rc=0 first_line={first[:100]!r}")
    else:
        fail("p2p.spawn.entrypoint", f"acp-remote -h rc={rc} err={err.strip()[:160]!r}")


def check_lane_notify(root: Path) -> None:
    probe_pkg = "./scripts/acceptance/task-tracking-s0-20261222/probe_lane_notify"
    inbox = os.environ.get("TT_S0_INBOX", "")
    created = ""
    if not inbox:
        inbox = created = tempfile.mkdtemp(prefix="tt-s0-inbox-")
    try:
        rc, out, err = run(["go", "run", probe_pkg, "-root", inbox], cwd=root, timeout=300)
        payload = None
        try:
            payload = json.loads(out.strip().splitlines()[-1]) if out.strip() else None
        except Exception:
            payload = None
        files = sorted(str(p) for p in Path(inbox).glob("lane-tt-s0-p2p/*.json"))
        done_file = None
        for path in files:
            try:
                ev = json.loads(Path(path).read_text(encoding="utf-8"))
            except Exception:
                continue
            if ev.get("kind") == "done":
                done_file = path
                break
        if rc == 0 and isinstance(payload, dict) and payload.get("done_kind") == "done" and done_file:
            ok("p2p.lane_notify.real_write",
               f"internal/laneinbox writer rc=0 done_seq={payload.get('done_seq')} "
               f"marker={payload.get('done_marker')} file={done_file}")
        else:
            fail("p2p.lane_notify.real_write",
                 f"rc={rc} payload={payload!r} done_file={done_file!r} files={files} "
                 f"err={err.strip()[:160]!r}")
    finally:
        if created:
            shutil.rmtree(created, ignore_errors=True)


def check_keeper_readonly(root: Path) -> None:
    hits = []
    for path in sorted((root / "internal" / "keepersnap").glob("*.go")):
        if path.name.endswith("_test.go"):
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        for m in re.finditer(
                r"(?is)\b(insert\s+into|update|delete\s+from)\s+(tasks|task_events)\b"
                r"|\b(tasks|task_events)\b[^;\n]{0,80}\b(insert|update|delete)\b", text):
            hits.append(f"{path.name}:{text[:m.start()].count(chr(10)) + 1}")
    if hits:
        fail("p2p.keeper.no_task_writes", f"keeper writes task tables at {hits}")
    else:
        ok("p2p.keeper.no_task_writes",
           "internal/keepersnap has no INSERT/UPDATE/DELETE on tasks/task_events")


# ------------------------------------------------------- registration report

def print_registration(con: sqlite3.Connection) -> None:
    tables = {r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    rows = con.execute("SELECT version, name FROM schema_migrations ORDER BY version").fetchall()
    max_version = max((r[0] for r in rows), default=0)
    v14 = [n for v, n in rows if v == 14]
    task_cols = columns(con, "tasks") if "tasks" in tables else []
    lq_cols = columns(con, "lane_queue") if "lane_queue" in tables else []
    print("== REGISTRATION surface (inventory, not PASS/FAIL) ==", flush=True)
    print(f"REG   new_tables.task_events={ 'PRESENT' if 'task_events' in tables else 'ABSENT (new table required)' }; "
          f"tasks={'PRESENT legacy' if 'tasks' in tables else 'ABSENT'} cols={task_cols}", flush=True)
    print(f"REG   schema.high_water={max_version} applied={[(v, n) for v, n in rows]} "
          f"next_timestamp_identity> {max_version} (derive via registry; never hand-write)", flush=True)
    print(f"REG   7895.schema_v14={v14 or 'not applied'} conflict=do not reuse v14; "
          f"ac4df1d7 settled derived identities (pipeline/branch_events/train_changes)", flush=True)
    print(f"REG   7866.queue_surface=lane_queue cols={lq_cols} "
          f"claim_fields={[c for c in lq_cols if re.search('claim|epoch|lease_expires', c)]} "
          f"numeric_mapping=UNKNOWN (no branch map in accessible artifacts)", flush=True)
    print("REG   7908.interruption_s0=fix/lane-interrupt-s0-acceptance-20261222 "
          "docs/investigations/20261222/lane-interrupt-rootfix.md marker=LANE-INTERRUPT-S0-DONE; "
          "claim contract first=200 second=409; lane_events disposition journal", flush=True)
    print("REG   keeper=read-only metrics (no task-table writes); executor=tasks.jsonl is current "
          "authority -> demotion to background/attachment is an OPEN contract item", flush=True)
    print("REG   PLAN=file input today (PLAN.md / BRIDGE_PLAN_PATH) -> DB export is an OPEN "
          "contract item; S0 does not design it", flush=True)


# -------------------------------------------------------------------- modes

def seed_db(db: Path) -> tuple[dict[str, int], tuple]:
    now = 1700000000000
    con = connect(db, writable=True)
    try:
        con.execute("INSERT INTO tasks(trace_id,state,started_at,updated_at) VALUES(?,?,?,?)",
                    ("legacy-trace-s0", "active", now, now))
        con.execute("INSERT INTO lane_queue(ticket_id,dispatch_id,enqueued_at,updated_at) VALUES(?,?,?,?)",
                    ("tk-s0", "disp-s0", now, now))
        con.execute("INSERT INTO lane_events(lane_id,kind,created_at) VALUES(?,?,?)",
                    ("lane-s0", "p2p-probe", now))
        con.execute("INSERT INTO events(event_id,occurred_at,received_at,source,level,kind) "
                    "VALUES(?,?,?,?,?,?)", ("evt-s0", now, now, "bridge", "info", "p2p-probe"))
        con.execute("INSERT INTO pipeline_events(event_key,kind,created_at_ms) VALUES(?,?,?)",
                    ("pk-s0", "p2p-probe", now))
        con.execute("INSERT INTO lane_bindings(lane_id,lease_id,updated_at_ms) VALUES(?,?,?)",
                    ("lane-s0", "lease-s0", now))
        con.execute("INSERT INTO relay_agents(relay_agent_id,relay_group_id,name) VALUES(?,?,?)",
                    ("ra-s0", "rg-s0", "agent-s0"))
        con.execute("INSERT INTO changes(change_id,created_at_ms,updated_at_ms) VALUES(?,?,?)",
                    ("ch-s0", now, now))
        con.execute("INSERT INTO trains(train_id,created_at_ms,updated_at_ms) VALUES(?,?,?)",
                    ("tr-s0", now, now))
        con.execute("INSERT INTO train_changes(train_id,change_id,created_at_ms,updated_at_ms) "
                    "VALUES(?,?,?,?)", ("tr-s0", "ch-s0", now, now))
        con.commit()
        counts = {t: con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in SEED_TABLES}
        task_row = con.execute(
            "SELECT trace_id,state,started_at,updated_at FROM tasks WHERE trace_id=?",
            ("legacy-trace-s0",)).fetchone()
    finally:
        con.close()
    return counts, task_row


def build_binaries(root: Path, tmp: Path, args: argparse.Namespace) -> tuple[Path, Path | None]:
    bridge = Path(args.bin) if args.bin else tmp / "bridge"
    if not args.bin:
        print("== build bridge ==", flush=True)
        rc, out, err = run(["go", "build", "-o", str(bridge), "./cmd/bridge"], cwd=root)
        if rc != 0:
            print(f"BUILD FAIL bridge rc={rc}\n{out}\n{err}", flush=True)
            raise SystemExit(2)
    acp = Path(args.acp_bin) if args.acp_bin else None
    if acp is None and not args.no_probes:
        acp = tmp / "acp-remote"
        print("== build acp-remote (spawn P2P probe) ==", flush=True)
        rc, out, err = run(["go", "build", "-o", str(acp), "./cmd/acp-remote"], cwd=root)
        if rc != 0:
            print(f"BUILD FAIL acp-remote rc={rc}\n{out}\n{err}", flush=True)
            raise SystemExit(2)
    return bridge, acp


def run_phase(db: Path, *, phase: str, root: Path, bin_path: Path | None,
              acp_bin: Path | None, probes: bool,
              seeded_counts: dict[str, int] | None = None,
              seeded_task_row: tuple | None = None,
              stat_before: dict[str, tuple[int, int]] | None = None) -> tuple[int, int, int, str, int]:
    reset()
    con = connect(db)
    try:
        check_f2p(con)
        if phase != "target":
            check_p2p_db(con, db, bin_path=bin_path, seeded_counts=seeded_counts,
                         seeded_task_row=seeded_task_row, stat_before=stat_before)
        print_registration(con)
    finally:
        con.close()
    if phase != "target" and probes:
        check_spawn(acp_bin)
        check_lane_notify(root)
        check_keeper_readonly(root)
    return summary()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default="", help="existing bridge.db (read-only production check)")
    ap.add_argument("--self-test", action="store_true",
                    help="fixture self-test: current shape FAIL, target fixture PASS")
    ap.add_argument("--root", default=str(DEFAULT_ROOT), help="repo root")
    ap.add_argument("--bin", default="", help="prebuilt bridge binary")
    ap.add_argument("--acp-bin", default="", help="prebuilt acp-remote binary")
    ap.add_argument("--no-probes", action="store_true", help="skip spawn/lane_notify real probes")
    ap.add_argument("--keep-tmp", action="store_true")
    args = ap.parse_args()
    root = Path(args.root).resolve()
    self_test = args.self_test or not args.db

    if not self_test:
        db = Path(args.db)
        if not db.is_file():
            print(f"SETUP FAIL: db not found: {db}", flush=True)
            return 2
        bin_path = Path(args.bin) if args.bin else None
        before = {str(p): file_stat(p) for p in (db, Path(str(db) + "-wal"))}
        passed, failed, skipped, overall, rc = run_phase(
            db, phase="prod", root=root, bin_path=bin_path,
            acp_bin=Path(args.acp_bin) if args.acp_bin else None,
            probes=bool(args.acp_bin) and not args.no_probes, stat_before=before)
        print(f"SUMMARY pass={passed} fail={failed} skip={skipped} overall={overall} rc={rc}", flush=True)
        return rc

    tmp = Path(tempfile.mkdtemp(prefix="task-tracking-s0-"))
    inbox = tmp / "lane-inbox"
    inbox.mkdir(parents=True, exist_ok=True)
    os.environ["TT_S0_INBOX"] = str(inbox)
    try:
        bridge, acp = build_binaries(root, tmp, args)
        db = tmp / "state" / "bridge.db"
        db.parent.mkdir(parents=True, exist_ok=True)
        print("== migrate current-shape DB (real bridge binary) ==", flush=True)
        rc, out, err = run([str(bridge), "db", "migrate", "-db", str(db), "-json"])
        if rc != 0:
            print(f"SETUP FAIL migrate rc={rc}\n{out}\n{err}", flush=True)
            return 2
        counts, task_row = seed_db(db)
        con = connect(db)
        migrations_before = con.execute(
            "SELECT version, name FROM schema_migrations ORDER BY version").fetchall()
        con.close()

        print("== phase 1: CURRENT production shape (expect FAIL) ==", flush=True)
        cur = run_phase(db, phase="current", root=root, bin_path=bridge, acp_bin=acp,
                        probes=not args.no_probes, seeded_counts=counts,
                        seeded_task_row=task_row)
        check_migrate_idempotent(db, bridge, migrations_before)
        cur = summary()
        cur_f2p_fail = sum(1 for s, c, _ in RESULTS if s == "FAIL" and c in F2P_IDS)
        cur_p2p_fail = sum(1 for s, c, _ in RESULTS if s == "FAIL" and c not in F2P_IDS)
        print(f"SUMMARY pass={cur[0]} fail={cur[1]} skip={cur[2]} overall={cur[3]} rc={cur[4]}", flush=True)

        print("== phase 2: TARGET fixture shape (expect PASS on F2P) ==", flush=True)
        target = tmp / "target.db"
        shutil.copyfile(db, target)
        con = connect(target, writable=True)
        try:
            con.executescript((FIXTURES / "target_task_tracking.sql").read_text(encoding="utf-8"))
            con.commit()
        finally:
            con.close()
        tgt = run_phase(target, phase="target", root=root, bin_path=None, acp_bin=None,
                        probes=False)
        tgt_f2p_fail = sum(1 for s, c, _ in RESULTS if s == "FAIL" and c in F2P_IDS)
        print(f"SUMMARY pass={tgt[0]} fail={tgt[1]} skip={tgt[2]} overall={tgt[3]} rc={tgt[4]}", flush=True)

        good = (cur_f2p_fail == len(F2P_IDS) and cur_p2p_fail == 0 and tgt_f2p_fail == 0)
        print(f"SELF-TEST current_f2p_fail={cur_f2p_fail}/{len(F2P_IDS)} "
              f"current_p2p_fail={cur_p2p_fail} target_f2p_fail={tgt_f2p_fail} "
              f"RESULT={'PASS' if good else 'FAIL'} rc={0 if good else 1}", flush=True)
        if args.keep_tmp:
            print(f"ARTIFACTS {tmp}", flush=True)
        return 0 if good else 1
    finally:
        os.environ.pop("TT_S0_INBOX", None)
        if not args.keep_tmp:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
