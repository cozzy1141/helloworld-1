#!/usr/bin/python3
"""FAIL_TO_PASS acceptance fixtures for unified retention (2026-12-23).

Production shape (control plane hcss-ecs-47d5, 2026-12-23 21:03-21:06):
  * session-git 2.9G: 427 session dirs, 337 in the 6-24h band, only 11 >24h;
    the old hand cron used a 24h window and reclaimed 4 files/0.5MB while
    settled dirs piled up; 1371 root .json sidecars were orphaned after
    their history dir was deleted.
  * acp-transcripts 1.5G: 256 .jsonl / 568MB older than 24h but
    `bridge-retention transcript archive -archive-after 24h` dry-run reported
    scanned=686 candidates=2.  Root cause is code-level: session-archive's
    hard RECENT_GUARD_DAYS=7 ignored the configured window, and settle was
    decided from the tail event alone (turn_end) so a completed/cancelled
    session whose last event is a silent `length` was never a candidate.
  * 7 hand-installed cron entries in ~/bin plus the bridge-retention binary.

These fixtures are written against the production shape and must not be
weakened by the lane.  PASS_TO_PASS: active sessions are never candidates,
dry-run mutates nothing, a second apply reclaims 0, the escape switch is
inert, and an orphan sidecar/live sidecar distinction is stable.
"""
import gzip
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE / "disk-retention.py"
POLICY = HERE / "disk-retention-policy.json"
APPLY_ACK = "keeper-reviewed-dryrun"
AUDIT_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS retention_audit (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts_ms INTEGER NOT NULL,
  mode TEXT NOT NULL,
  tier TEXT NOT NULL,
  data_class TEXT NOT NULL,
  action TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  manifest_sha256 TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, seq)
);
"""


def age_path(path, hours):
    ts = time.time() - hours * 3600
    os.utime(path, (ts, ts))


def run_git(path, *args):
    env = dict(os.environ)
    env.update({"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                "GIT_COMMITTER_NAME": "t",
                "GIT_COMMITTER_EMAIL": "t@example.invalid"})
    subprocess.run(["git", "-C", str(path)] + list(args), check=True,
                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)


def write_acp_transcript(path, session_id, tail_kind="turn_end"):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"v": 1, "sessionId": session_id}) + "\n")
        for i in range(30):
            fh.write(json.dumps({"kind": "progress", "i": i,
                                 "pad": "x" * 100}) + "\n")
        fh.write(json.dumps({"kind": tail_kind}) + "\n")


def write_claude_transcript(path, tail_type="assistant", stop_reason="end_turn"):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"type": "summary", "summary": "s"}) + "\n")
        fh.write(json.dumps({"type": "user", "message": {"role": "user"}}) + "\n")
        fh.write(json.dumps({"type": tail_type,
                             "message": {"role": "assistant",
                                         "stop_reason": stop_reason}}) + "\n")


def make_codeg_db(path, rows):
    con = sqlite3.connect(str(path))
    con.execute("CREATE TABLE conversations (id TEXT PRIMARY KEY, status TEXT)")
    con.executemany("INSERT INTO conversations(id,status) VALUES (?,?)", rows)
    con.commit()
    con.close()


def tree_digest(root):
    import hashlib
    h = hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            p = Path(dirpath) / name
            h.update(str(p.relative_to(root)).encode())
            if p.is_symlink():
                h.update(b"L" + os.readlink(p).encode())
            else:
                h.update(b"F" + p.read_bytes())
    return h.hexdigest()


class UnifiedRetentionTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="unified-retention-")
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.tree = self.tmp / "tree"
        self.tr = self.tree / "acp-transcripts"
        self.gitroot = self.tree / "session-git"
        self.backups = self.tree / "session-backups"
        self.claude = self.tree / "claude-projects"
        self.audit_root = self.tree / "audit-log"
        self.db_baks = self.tree / "db-baks"
        self.binaries = self.tree / "acp-binaries"
        self.idx = self.tmp / "archive-index.jsonl"
        self.lock = self.tmp / "retention.lock"
        self.state = self.tmp / "retention-state.json"
        self.manifest = self.tmp / "manifest.json"
        self.apply_manifest = self.tmp / "apply-manifest.json"
        self.bridge_db = self.tree / "bridge.db"
        self.codeg_db = self.tmp / "codeg.db"
        self.policy = self.tmp / "policy.json"
        self.log = self.tmp / "retention.log"

        for d in (self.tr, self.gitroot, self.backups, self.claude,
                  self.audit_root, self.db_baks, self.binaries):
            d.mkdir(parents=True, exist_ok=True)
        (self.backups / "SETTLED-SESSIONS-MIGRATED").write_text("ok\n")

        # codeg DB: settled, active, cancelled, pending and a length tail.
        make_codeg_db(self.codeg_db, [
            ("sid-settled", "completed"),
            ("sid-active", "in_progress"),
            ("sid-cancel", "cancelled"),
            ("sid-pending", "pending_review"),
            ("sid-length-done", "completed"),
        ])

        # git repo: main plus a merged feature branch.
        self.repo = self.tree / "repo"
        self.repo.mkdir()
        run_git(self.repo, "init", "-b", "main")
        (self.repo / "f.txt").write_text("base\n")
        run_git(self.repo, "add", "f.txt")
        run_git(self.repo, "commit", "-m", "base")
        run_git(self.repo, "branch", "fix/merged")
        self.merged_head = subprocess.check_output(
            ["git", "-C", str(self.repo), "rev-parse", "fix/merged"],
            text=True).strip()

        # session-git: active session is old+merged but must never be picked;
        # settled session is only 6h old and should be picked from now on.
        self.active_dir = self.gitroot / "sid-active"
        self.settled_dir = self.gitroot / "sid-settled"
        self.active_paths = self._history(self.active_dir, "sid-active", 30)
        self.settled_paths = self._history(self.settled_dir, "sid-settled", 6)

        # sidecars: orphan (no dir), live (dir exists), active-DB (no dir).
        self.orphan_sidecar = self.gitroot / "orphan-sidecar.json"
        self.live_sidecar = self.gitroot / "live-sidecar.json"
        self.active_sidecar = self.gitroot / "active-sidecar.json"
        self.live_dir = self.gitroot / "live-sidecar"
        self.live_dir.mkdir()
        for p, sid in ((self.orphan_sidecar, "orphan-sidecar"),
                       (self.live_sidecar, "live-sidecar"),
                       (self.active_sidecar, "sid-active")):
            p.write_text(json.dumps({
                "version": 2, "sid": sid, "trace": "t-" + sid,
                "at": int(time.time()) - 3 * 3600,
                "dirty": False,
                "repos": [{"path": str(self.repo), "head": self.merged_head,
                           "branch": "fix/merged", "dirty": False}]}))
            age_path(p, 3)

        # transcripts: DB says completed/cancelled but tail is silent length;
        # active has a settled-looking turn_end tail; unknown has length.
        self.tr_length_done = self.tr / "length-done.jsonl"
        write_acp_transcript(self.tr_length_done, "sid-length-done",
                             tail_kind="length")
        age_path(self.tr_length_done, 48)
        self.tr_cancel = self.tr / "cancel-length.jsonl"
        write_acp_transcript(self.tr_cancel, "sid-cancel", tail_kind="length")
        age_path(self.tr_cancel, 48)
        self.tr_active = self.tr / "active-turn.jsonl"
        write_acp_transcript(self.tr_active, "sid-active", tail_kind="turn_end")
        age_path(self.tr_active, 48)
        self.tr_pending = self.tr / "pending-turn.jsonl"
        write_acp_transcript(self.tr_pending, "sid-pending", tail_kind="turn_end")
        age_path(self.tr_pending, 48)
        self.tr_unknown = self.tr / "unknown-length.jsonl"
        write_acp_transcript(self.tr_unknown, "sid-unknown", tail_kind="length")
        age_path(self.tr_unknown, 48)
        self.tr_turnend_2d = self.tr / "turnend-2d.jsonl"
        write_acp_transcript(self.tr_turnend_2d, "sid-no-db",
                             tail_kind="turn_end")
        age_path(self.tr_turnend_2d, 48)

        # claude projects: settled old vs fresh in-flight.
        self.claude_settled = self.claude / "proj" / "settled.jsonl"
        write_claude_transcript(self.claude_settled)
        age_path(self.claude_settled, 48)
        self.claude_inflight = self.claude / "proj" / "inflight.jsonl"
        write_claude_transcript(self.claude_inflight)

        # audit log over the configured size, but touched recently enough to
        # be an active writer (settle guard keeps it).
        self.audit_log = self.audit_root / "audit.log"
        self.audit_log.write_bytes(b"A" * (2 << 20))
        age_path(self.audit_log, 2)

        # db baks: newest 1 per family is kept, older one is past canary.
        self.bak_old = self.db_baks / "bridge.db.bak-pre880dd98"
        self.bak_old.write_bytes(b"O" * 4096)
        age_path(self.bak_old, 48)
        self.bak_new = self.db_baks / "bridge.db.bak-current"
        self.bak_new.write_bytes(b"N" * 4096)
        age_path(self.bak_new, 1)
        self.bak_only = self.db_baks / "codeg.db.bak-only"
        self.bak_only.write_bytes(b"C" * 4096)
        age_path(self.bak_only, 48)

        # acp binaries: 4 versions, newest 2 + current symlink protected.
        self.version_paths = []
        for i in range(1, 5):
            d = self.binaries / ("acp-v%d" % i)
            d.mkdir()
            (d / "bin").write_bytes(b"B" * 1024)
            age_path(d / "bin", 100 - i * 10)
            age_path(d, 100 - i * 10)
            self.version_paths.append(d)
        os.symlink("acp-v4", self.binaries / "current")

        # bridge.db with the registered retention_audit table.
        con = sqlite3.connect(str(self.bridge_db))
        con.executescript(AUDIT_TABLE_SQL)
        con.commit()
        con.close()

        # policy copy with test-sized thresholds; root paths are remapped by
        # --root so no production path is ever touched.
        doc = json.loads(POLICY.read_text())
        doc.setdefault("transcripts", {})["archive_after_days"] = 1
        doc.setdefault("transcripts", {})["recent_guard_hours"] = 24
        doc.setdefault("session_git", {})["settled_after_hours"] = 3
        doc.setdefault("session_git", {})["sidecar_settled_after_hours"] = 3
        doc.setdefault("audit_log", {}).update(
            {"max_bytes": 1 << 20, "max_age_days": 30,
             "settle_minutes": 10, "keep_archives": 2})
        doc.setdefault("db_baks", {}).update(
            {"keep_per_family": 1, "canary_hours": 24})
        doc.setdefault("acp_binaries", {}).update(
            {"keep_versions": 2, "settled_after_hours": 1})
        doc.setdefault("claude_projects", {}).update(
            {"recent_guard_hours": 24, "archive_after_hours": 24})
        self.policy.write_text(json.dumps(doc, indent=2) + "\n")

    def _history(self, d, sid, age_hours):
        d.mkdir(parents=True, exist_ok=True)
        paths = []
        for i in range(10):
            p = d / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps({
                "version": 2, "sid": sid, "trace": "t-" + sid,
                "at": int(time.time() - age_hours * 3600),
                "dirty": False,
                "repos": [{"path": str(self.repo), "head": self.merged_head,
                           "branch": "fix/merged", "dirty": False}],
            }))
            age_path(p, age_hours)
            paths.append(p)
        return paths

    def base_args(self, *extra):
        return [sys.executable, str(TOOL),
                "--root", str(self.tree),
                "--config", str(self.policy),
                "--index", str(self.idx),
                "--lock", str(self.lock),
                "--state", str(self.state),
                "--codeg-db", str(self.codeg_db),
                "--bridge-db", str(self.bridge_db),
                "--dry-run-manifest", str(self.manifest),
                "--apply-manifest", str(self.apply_manifest),
                "--now", str(time.time())] + list(extra)

    def run_tool(self, *extra, env=None):
        e = dict(os.environ)
        e["TMPDIR"] = str(self.tmp)
        e.pop("BRIDGE_DISK_RETENTION_DISABLED", None)
        if env:
            e.update(env)
        proc = subprocess.run(self.base_args(*extra), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, env=e,
                              check=False)
        events = []
        for line in proc.stdout.splitlines():
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
        return proc, events

    @staticmethod
    def items(events):
        return [e for e in events if e.get("event") == "item"]

    @staticmethod
    def summary(events):
        found = [e for e in events if e.get("event") == "summary"]
        return found[-1] if found else {}

    def test_fail_to_pass_session_git_settled_6h_and_active_never(self):
        proc, events = self.run_tool("--disk-free-gib", "8.0")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        items = {e["path"]: e for e in self.items(events)}
        # 6h settled history: only the 2 oldest (beyond keep=8) are candidates.
        self.assertEqual(items[str(self.settled_paths[0])]["action"],
                         "reclaim-session-git", items[str(self.settled_paths[0])])
        self.assertEqual(items[str(self.settled_paths[1])]["action"],
                         "reclaim-session-git")
        self.assertEqual(items[str(self.settled_paths[2])]["action"], "skip")
        # active DB session is 30 days old and merged, but never a candidate.
        for p in self.active_paths:
            self.assertEqual(items[str(p)]["action"], "skip", items[str(p)])
            self.assertIn("active", items[str(p)]["reason"])

    def test_fail_to_pass_transcript_db_plus_tail(self):
        proc, events = self.run_tool("--disk-free-gib", "8.0")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        items = {e["path"]: e for e in self.items(events)}
        for p in (self.tr_length_done, self.tr_cancel, self.tr_turnend_2d):
            self.assertEqual(items[str(p)]["action"], "archive", items[str(p)])
        self.assertEqual(items[str(self.tr_active)]["action"], "skip")
        self.assertIn("active", items[str(self.tr_active)]["reason"])
        self.assertEqual(items[str(self.tr_pending)]["action"], "skip")
        self.assertIn("pending", items[str(self.tr_pending)]["reason"])
        self.assertEqual(items[str(self.tr_unknown)]["action"], "skip")
        self.assertIn("unknown", items[str(self.tr_unknown)]["reason"])

    def test_fail_to_pass_orphan_sidecar(self):
        proc, events = self.run_tool("--disk-free-gib", "8.0")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        items = {e["path"]: e for e in self.items(events)}
        self.assertEqual(items[str(self.orphan_sidecar)]["action"],
                         "reclaim-session-git")
        self.assertEqual(items[str(self.live_sidecar)]["action"], "skip")
        self.assertEqual(items[str(self.active_sidecar)]["action"], "skip")
        self.assertIn("active", items[str(self.active_sidecar)]["reason"])

    def test_fail_to_pass_manifest_and_audit_apply(self):
        before = tree_digest(self.tree)
        proc, events = self.run_tool("--disk-free-gib", "8.0")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(tree_digest(self.tree), before,
                         "dry-run must not mutate tree")
        self.assertTrue(self.manifest.exists(), proc.stdout + proc.stderr)
        m = json.loads(self.manifest.read_text())
        self.assertEqual(m["schema"], "bridge-retention-manifest/v1")
        self.assertEqual(m["mode"], "dry-run")
        self.assertIn("sources", m)
        for cls in ("transcripts", "session-git", "claude-projects",
                    "audit-log", "db-baks", "acp-binaries"):
            self.assertIn(cls, m["sources"], cls)
            src = m["sources"][cls]
            for key in ("candidates", "candidate_bytes", "oldest_age_hours",
                        "observed_bytes", "reconcile"):
                self.assertIn(key, src, (cls, key))
            self.assertLessEqual(src["candidates"]["reclaim_bytes"],
                                 src["observed_bytes"] + 1, cls)

        proc, events = self.run_tool("--disk-free-gib", "8.0", "--apply",
                                     "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s = self.summary(events)
        self.assertEqual(s["mode"], "apply")
        self.assertGreater(s["reclaimed_bytes"], 0)
        self.assertTrue(self.apply_manifest.exists())
        am = json.loads(self.apply_manifest.read_text())
        self.assertEqual(am["schema"], "bridge-retention-apply-manifest/v1")
        self.assertTrue(am["plan_sha256"])
        self.assertTrue(am["manifest_matches_plan"])
        self.assertGreater(am["summary"]["reclaimed_bytes"], 0)
        con = sqlite3.connect(str(self.bridge_db))
        rows = con.execute("SELECT run_id, data_class, action, path, bytes "
                           "FROM retention_audit").fetchall()
        con.close()
        self.assertTrue(rows, "apply must write real audit rows")
        self.assertEqual({r[0] for r in rows}, {am["run_id"]})
        classes = {r[1] for r in rows}
        for cls in ("transcripts", "session-git", "claude-projects",
                    "audit-log", "db-baks", "acp-binaries"):
            self.assertIn(cls, classes, classes)

        # PASS_TO_PASS: second apply is idempotent and reclaims 0.
        proc, events = self.run_tool("--disk-free-gib", "8.0", "--apply",
                                     "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.summary(events)["reclaimed_bytes"], 0)

    def test_pass_to_pass_escape_is_inert(self):
        before = tree_digest(self.tree)
        proc, events = self.run_tool(
            "--apply", "--apply-ack", APPLY_ACK,
            env={"BRIDGE_DISK_RETENTION_DISABLED": "1"})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(tree_digest(self.tree), before)
        s = self.summary(events)
        self.assertTrue(s["halted"])
        self.assertEqual(s["escape"], "on")
        self.assertFalse(self.manifest.exists())
        self.assertFalse(self.apply_manifest.exists())

    def test_deleted_open_guard_breaker(self):
        spec = importlib.util.spec_from_file_location(
            "retention_unified", str(HERE / "retention_unified.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        proc = self.tmp / "proc"
        big = self.tmp / "big-deleted.bin"
        with open(big, "wb") as fh:
            fh.truncate(3 << 30)
        fddir = proc / "4242" / "fd"
        fddir.mkdir(parents=True)
        os.symlink(str(big) + " (deleted)", fddir / "7")
        scan = mod.deleted_open_scan(str(proc))
        self.assertGreaterEqual(scan["bytes"], 3 << 30)
        guard = mod.deleted_open_guard(scan, 2 << 30)
        self.assertEqual(guard["state"], "stop-new-dispatch")
        small = mod.deleted_open_guard({"bytes": 41 << 20}, 2 << 30)
        self.assertEqual(small["state"], "ok")


if __name__ == "__main__":
    unittest.main()
