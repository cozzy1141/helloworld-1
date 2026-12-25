#!/usr/bin/python3
"""FAIL_TO_PASS: codeg.db .bak family retention (2026-12-25).

Evidence: live codeg.db is ~/.local/share/codeg/codeg.db
(deploy/systemd/bridge-reconciler-owner.service, deploy/docker/
compose.control.yml, deploy/mount-codeg.sh); the unified db_baks class
only scanned ~/.local/state/bridge, so codeg baks beside the live DB
were never covered.  Production codeg baks beside the live DB are
hand-made pre-change copies named codeg.db.bak-20261223-1335-
preunicom-mcpfix and codeg.db.bak-20261223-directfetch (2026-12-25
coordinator evidence); there is no codeg.db.bak-pre<sha> evidence, so
the codeg whitelist is exactly codeg.db.bak plus
codeg.db.bak-<YYYYMMDD>[-<HHMM>][-<lowercase-slug>] and every other
codeg.db.bak* name (incl. bak-pre<sha> and codeg.db.db.bak) is
fail-closed (skip, never delete).  Bridge-family naming is unchanged.
Keep newest 1 per family,
older only past the 24h canary, and only when the newest passes
SQLite integrity_check; a corrupt newest deletes nothing.  The live
codeg.db and its -wal/-shm are never candidates.
"""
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
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, ts_ms INTEGER NOT NULL,
  mode TEXT NOT NULL, tier TEXT NOT NULL, data_class TEXT NOT NULL,
  action TEXT NOT NULL, path TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '',
  manifest_sha256 TEXT NOT NULL DEFAULT '', host TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, seq));
"""


def age_path(path, hours):
    ts = time.time() - hours * 3600
    os.utime(path, (ts, ts))


def make_sqlite(path, payload=b"x" * 4096):
    con = sqlite3.connect(str(path))
    con.execute("CREATE TABLE t (v BLOB)")
    con.execute("INSERT INTO t VALUES (?)", (payload,))
    con.commit()
    con.close()


class CodegDbBakRetentionTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="codeg-bak-")
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.tree = self.tmp / "tree"
        self.codeg_root = self.tree / "codeg-db-baks"
        self.legacy_root = self.tree / "db-baks"
        for d in (self.codeg_root, self.legacy_root,
                  self.tree / "acp-transcripts",
                  self.tree / "session-backups",
                  self.tree / "session-git",
                  self.tree / "claude-projects",
                  self.tree / "audit-log",
                  self.tree / "acp-binaries"):
            d.mkdir(parents=True, exist_ok=True)
        (self.tree / "session-backups" / "SETTLED-SESSIONS-MIGRATED"
         ).write_text("ok\n")
        self.bridge_db = self.tree / "bridge.db"
        con = sqlite3.connect(str(self.bridge_db))
        con.executescript(AUDIT_TABLE_SQL)
        con.commit()
        con.close()
        # Live codeg DB + WAL/SHM beside the baks: never candidates.
        self.live = self.codeg_root / "codeg.db"
        make_sqlite(self.live)
        self.wal = self.codeg_root / "codeg.db-wal"
        self.wal.write_bytes(b"W" * 4096)
        self.shm = self.codeg_root / "codeg.db-shm"
        self.shm.write_bytes(b"S" * 4096)
        for p in (self.live, self.wal, self.shm):
            age_path(p, 96)
        doc = json.loads(POLICY.read_text())
        doc.setdefault("docker", {})["enabled"] = False
        doc.setdefault("db_baks", {}).update(
            {"keep_per_family": 1, "canary_hours": 24})
        self.policy = self.tmp / "policy.json"
        self.policy.write_text(json.dumps(doc, indent=2) + "\n")

    def add_baks(self, newest_valid=True):
        newest = self.codeg_root / "codeg.db.bak-20261224-1200-latest"
        if newest_valid:
            make_sqlite(newest)
        else:
            newest.write_bytes(b"not-a-sqlite-db" * 512)
        age_path(newest, 1)
        young = self.codeg_root / "codeg.db.bak"
        young.write_bytes(b"Y" * 4096)
        age_path(young, 2)  # inside 24h canary
        old1 = self.codeg_root / "codeg.db.bak-20261223-1335-preunicom-mcpfix"
        old1.write_bytes(b"O" * 4096)
        age_path(old1, 48)
        old2 = self.codeg_root / "codeg.db.bak-20261223-directfetch"
        old2.write_bytes(b"P" * 4096)
        age_path(old2, 72)
        unknown = self.codeg_root / "codeg.db.bak-only"
        unknown.write_bytes(b"U" * 4096)
        age_path(unknown, 96)
        return newest, young, old1, old2, unknown

    def run_tool(self, *extra, env=None):
        e = dict(os.environ)
        e["TMPDIR"] = str(self.tmp)
        e.pop("BRIDGE_DISK_RETENTION_DISABLED", None)
        e.pop("BRIDGE_CODEG_DB_BAK_RETENTION_DISABLED", None)
        if env:
            e.update(env)
        args = [sys.executable, str(TOOL),
                "--root", str(self.tree),
                "--config", str(self.policy),
                "--index", str(self.tmp / "index.jsonl"),
                "--lock", str(self.tmp / "retention.lock"),
                "--state", str(self.tmp / "retention-state.json"),
                "--codeg-db", str(self.live),
                "--bridge-db", str(self.bridge_db),
                "--dry-run-manifest", str(self.tmp / "manifest.json"),
                "--apply-manifest", str(self.tmp / "apply-manifest.json"),
                "--now", str(time.time()),
                "--disk-free-gib", "8.0"] + list(extra)
        proc = subprocess.run(args, stdout=subprocess.PIPE,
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
        return {e["path"]: e for e in events if e.get("event") == "item"}

    def test_dry_run_plans_old_codeg_baks_only(self):
        newest, young, old1, old2, unknown = self.add_baks()
        proc, events = self.run_tool()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        items = self.items(events)
        self.assertEqual(items[str(old1)]["action"], "delete-db-bak", items)
        self.assertEqual(items[str(old2)]["action"], "delete-db-bak", items)
        self.assertEqual(items[str(newest)]["action"], "skip", items)
        self.assertEqual(items[str(young)]["action"], "skip", items)
        self.assertIn("canary", items[str(young)]["reason"])
        self.assertEqual(items[str(unknown)]["action"], "skip", items)
        for p in (self.live, self.wal, self.shm):
            self.assertNotIn(str(p), items)
            self.assertTrue(p.exists())
        for p in (newest, young, old1, old2, unknown):
            self.assertTrue(p.exists(), "dry-run deleted %s" % p)

    def test_apply_deletes_old_and_second_run_idempotent(self):
        newest, young, old1, old2, unknown = self.add_baks()
        proc, events = self.run_tool("--apply", "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertFalse(old1.exists())
        self.assertFalse(old2.exists())
        for p in (newest, young, unknown, self.live, self.wal, self.shm):
            self.assertTrue(p.exists(), p)
        proc, events = self.run_tool("--apply", "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        items = self.items(events)
        deletes = [p for p, e in items.items()
                   if e["action"] == "delete-db-bak"
                   and "codeg" in Path(p).name]
        self.assertEqual(deletes, [], items)
        for p in (newest, young, unknown, self.live, self.wal, self.shm):
            self.assertTrue(p.exists(), p)

    def test_corrupt_newest_deletes_nothing(self):
        newest, young, old1, old2, unknown = self.add_baks(
            newest_valid=False)
        proc, events = self.run_tool("--apply", "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        for p in (newest, young, old1, old2, unknown,
                  self.live, self.wal, self.shm):
            self.assertTrue(p.exists(), "corrupt newest still deleted %s" % p)
        items = self.items(events)
        self.assertEqual(items[str(old1)]["action"], "skip", items)
        self.assertIn("integrity", items[str(old1)]["reason"])

    def test_escape_env_disables_codeg_family(self):
        newest, young, old1, old2, unknown = self.add_baks()
        proc, events = self.run_tool(
            "--apply", "--apply-ack", APPLY_ACK,
            env={"BRIDGE_CODEG_DB_BAK_RETENTION_DISABLED": "1"})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        for p in (newest, young, old1, old2, unknown):
            self.assertTrue(p.exists(), p)

    def test_legacy_root_codeg_strict_and_unknown_forms(self):
        newest = self.legacy_root / "codeg.db.bak-20261224-1200-latest"
        make_sqlite(newest)
        age_path(newest, 1)
        old = self.legacy_root / "codeg.db.bak-20261223-directfetch"
        old.write_bytes(b"O" * 4096)
        age_path(old, 48)
        unknown_old = self.legacy_root / "codeg.db.bak-only"
        unknown_old.write_bytes(b"C" * 4096)
        age_path(unknown_old, 96)
        unknown_newer = self.legacy_root / "codeg.db.bak-whatever"
        unknown_newer.write_bytes(b"D" * 4096)
        age_path(unknown_newer, 90)
        bak_pre = self.legacy_root / "codeg.db.bak-preabc1234-20261224"
        bak_pre.write_bytes(b"E" * 4096)
        age_path(bak_pre, 96)
        orig = self.legacy_root / "codeg.db.orig"
        orig.write_bytes(b"F" * 4096)
        age_path(orig, 96)
        db_bak = self.legacy_root / "codeg.db.db.bak"
        db_bak.write_bytes(b"G" * 4096)
        age_path(db_bak, 96)
        proc, events = self.run_tool("--apply", "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertFalse(old.exists())
        for p in (newest, unknown_old, unknown_newer, bak_pre, orig,
                  db_bak):
            self.assertTrue(p.exists(), p)


    def test_codeg_name_whitelist_exact(self):
        sys.path.insert(0, str(HERE))
        import retention_unified as RU
        ok = ["codeg.db.bak",
              "codeg.db.bak-20261223-1335-preunicom-mcpfix",
              "codeg.db.bak-20261223-directfetch",
              "codeg.db.bak-20261223",
              "codeg.db.bak-20261223-1335"]
        bad = ["codeg.db.bak-preabc1234-20261224",
               "codeg.db.bak-preabc1234",
               "codeg.db.db.bak", "codeg.db.bak-only",
               "codeg.db.bak-whatever", "codeg.db.orig",
               "codeg.db.bak-2026122", "codeg.db.bak-20261223-DirectFetch",
               "codeg.db.bak-20261223_directfetch", "codeg.db.bak-",
               "bridge.db.bak-pre880dd98"]
        for n in ok:
            self.assertTrue(RU.codeg_bak_name_ok(n), n)
        for n in bad:
            self.assertFalse(RU.codeg_bak_name_ok(n), n)
        # A stale/widened policy pattern list must never widen the
        # evidenced whitelist (fail-closed intersection).
        stale = [r"^codeg\.db\.bak-pre[0-9a-fA-F]{7}.*$"]
        self.assertFalse(RU.codeg_bak_name_ok(
            "codeg.db.bak-preabc1234-20261224", stale))

    def test_policy_codeg_patterns_and_db_path(self):
        doc = json.loads(POLICY.read_text())
        self.assertEqual(doc["db_baks"]["codeg_name_patterns"], [
            r"^codeg\.db\.bak$",
            r"^codeg\.db\.bak-\d{8}(-\d{4})?(-[a-z0-9-]+)?$"])
        # Evidence (systemd/compose/mount-codeg/agent-env) is unanimous:
        # ~/.local/share/codeg/codeg.db, not ~/.local/state/codeg.
        self.assertEqual(doc["codeg_db"]["path"],
                         "~/.local/share/codeg/codeg.db")
        # Bridge-family patterns unchanged.
        self.assertEqual(doc["db_baks"]["patterns"],
                         [".db.bak", ".bak-pre"])

    def test_symlink_bak_never_deleted(self):
        newest, young, old1, old2, unknown = self.add_baks()
        target = self.tmp / "outside-target"
        target.write_bytes(b"T" * 4096)
        link = self.codeg_root / "codeg.db.bak-20261219-0900-linked"
        os.symlink(str(target), str(link))
        age_path(target, 96)
        proc, events = self.run_tool("--apply", "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(link.is_symlink())
        self.assertTrue(target.exists())
        self.assertFalse(old1.exists())


if __name__ == "__main__":
    unittest.main()
