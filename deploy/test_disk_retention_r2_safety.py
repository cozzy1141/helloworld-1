#!/usr/bin/python3
"""R2 apply-safety fixtures: fail-first for retention/over-limit/guards.

RED before this slice: apply had no per-item manifest/rollback output, no
central regenerable-only deletion guard, and dry-run/apply selection was not
pinned across over-limit, retention-period, and in-flight/uncertain classes.

The fixture uses only disposable temp trees (never production paths). It
asserts:
  * over-limit selection (backups count cap + session-git keep cap) is
    identical in dry-run and apply, with a 0600 atomic manifest carrying
    per-item path/bytes/reason and rollback instructions;
  * transcript retention periods (14d archive / 90d archive retention) and
    in-flight/uncertain tails protect files fail-closed;
  * in-flight/uncertain/unsettled rows across transcripts, backups,
    session-git, and lane-inbox survive a critical-tier apply;
  * the deletion guard rejects unknown ops/data_classes/actions/paths and
    protected paths, and unknown files are never touched;
  * dry-run is the default, escape is off by default, and escape/blocked
    apply write no manifest/state/heartbeat and mutate nothing;
  * the production wrapper passes --manifest through and records its hash.
"""
import gzip
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE / "disk-retention.py"
WRAPPER = HERE / "retention-apply-prod.py"
POLICY = HERE / "disk-retention-policy.json"
ACK = "keeper-reviewed-dryrun"
MANIFEST_SCHEMA = "bridge-disk-retention-apply-manifest/v1"


def age_path(path, days, now=None):
    now = time.time() if now is None else now
    ts = now - days * 86400.0
    os.utime(path, (ts, ts))


def write_transcript(path, kind="turn_end", now=None, age_days=0.0,
                     malformed_tail=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"v": 1, "sessionId": path.stem}) + "\n")
        for i in range(30):
            fh.write(json.dumps({"kind": "progress", "i": i,
                                 "pad": "x" * 100}) + "\n")
        fh.write(json.dumps({"kind": kind, "n": 30}) + "\n")
        if malformed_tail:
            fh.write('{"kind": "partial"')
    if age_days:
        age_path(path, age_days, now=now)
    return path


def run_git(path, *args):
    env = dict(os.environ)
    env.update({"GIT_AUTHOR_NAME": "t",
                "GIT_AUTHOR_EMAIL": "t@example.invalid",
                "GIT_COMMITTER_NAME": "t",
                "GIT_COMMITTER_EMAIL": "t@example.invalid"})
    subprocess.run(["git", "-C", str(path)] + list(args), check=True,
                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)


def tree_digest(root):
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


def parse_events(text):
    events = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return events


def items(events):
    return [e for e in events if e.get("event") == "item"]


def summary(events):
    found = [e for e in events if e.get("event") == "summary"]
    return found[-1] if found else {}


def write_gz(path, raw, age_days, now, index_path=None, bytes_in=None,
             include_index=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(path, "wb") as fh:
        fh.write(raw)
    age_path(path, age_days, now=now)
    if include_index and index_path is not None:
        rec = {
            "v": 1, "schema": "bridge-session-archive-index/v1",
            "ts": "2026-09-01T00:00:00Z", "action": "archive",
            "source": "transcripts",
            "original_path": str(path)[:-3],
            "archive_path": str(path),
            "bytes_in": len(raw) if bytes_in is None else bytes_in,
            "bytes_out": path.stat().st_size,
        }
        with open(index_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")
    return path


def lane_fixture(root, lane_id, kinds, age_hours, now, skip_seq=None):
    lane_dir = root / lane_id
    lane_dir.mkdir(parents=True, exist_ok=True)
    seq = 1
    for kind in kinds:
        if skip_seq and seq == skip_seq:
            seq += 1
        stamp = time.strftime("%Y%m%dT%H%M%SZ",
                              time.gmtime(now - age_hours * 3600 + seq))
        p = lane_dir / ("%d-%s-%s.json" % (seq, kind, stamp))
        doc = {"v": 1, "lane_id": lane_id, "external_id": "ext-" + lane_id,
               "seq": seq, "kind": kind, "summary": "fixture",
               "ts": int(now - age_hours * 3600 + seq)}
        if kind == "done":
            doc.update({"marker": "FIXTURE-DONE", "branch": "fix/fixture",
                        "commit": "abcdef1"})
        p.write_text(json.dumps(doc) + "\n", encoding="utf-8")
        ts = now - age_hours * 3600 + seq
        os.utime(p, (ts, ts))
        seq += 1
    ts = now - age_hours * 3600
    os.utime(lane_dir, (ts, ts))
    return lane_dir


class DiskRetentionR2SafetyTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(
            prefix="disk-retention-r2-safety-")
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.tree = self.tmp / "tree"
        self.tr = self.tree / "acp-transcripts" / "agent"
        self.pi = self.tree / "pi-sessions"
        self.backups = self.tree / "session-backups"
        self.gitroot = self.tree / "session-git"
        self.lane_inbox = self.tree / "lane-inbox"
        self.idx = self.tmp / "archive-index.jsonl"
        self.lock = self.tmp / "disk-retention.lock"
        self.state = self.tmp / "disk-retention-state.json"
        self.heartbeat = self.tmp / "disk-retention-heartbeat.json"
        self.disabled_file = self.tmp / "disk-retention.disabled"
        self.alert_inbox = self.tmp / "alert-inbox"
        self.now = time.time()
        self.base_env = dict(os.environ)
        self.base_env["HOME"] = str(self.home)
        self.base_env["TMPDIR"] = str(self.tmp)
        for key in ("BRIDGE_RETENTION_APPLY_DISABLED",
                    "BRIDGE_DISK_RETENTION_DISABLED",
                    "BRIDGE_IMAGE_RETENTION_DISABLED",
                    "BRIDGE_DISK_RETENTION_APPLY_ACK"):
            self.base_env.pop(key, None)
        self.policy = self.write_policy()

    def write_policy(self, mutate=None, name="policy.json"):
        doc = json.loads(POLICY.read_text(encoding="utf-8"))
        doc.setdefault("transcripts", {})["settle_seconds"] = 0
        # This safety suite pins the base settled windows.  The unified
        # retention owner uses a 24h guard plus low-watermark acceleration;
        # that behavior is covered by test_unified_retention.py.
        doc["transcripts"]["recent_guard_hours"] = (
            float(doc["transcripts"].get("archive_after_days", 14)) * 24.0)
        doc.setdefault("guards", {}).setdefault(
            "watermark_accel", {})["enabled"] = False
        if mutate:
            mutate(doc)
        path = self.tmp / name
        path.write_text(json.dumps(doc), encoding="utf-8")
        return path

    def tool_cmd(self, *extra, policy=None, root=None, state=None,
                 lock=None, heartbeat=None):
        return [sys.executable, str(TOOL),
                "--config", str(policy or self.policy),
                "--root", str(root or self.tree),
                "--index", str(self.idx),
                "--lock", str(lock or self.lock),
                "--state", str(state or self.state),
                "--disabled-file", str(self.disabled_file),
                "--lane-inbox-root", str(self.alert_inbox),
                "--no-alert",
                "--now", str(self.now)] + list(extra)

    def run_tool(self, *extra, env=None, **kwargs):
        e = dict(self.base_env)
        if env:
            e.update(env)
        proc = subprocess.run(self.tool_cmd(*extra, **kwargs),
                              stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, env=e,
                              check=False)
        return proc, parse_events(proc.stdout)

    def make_backups(self, count=5):
        self.backups.mkdir(parents=True, exist_ok=True)
        paths = []
        for i in range(count):
            d = self.backups / ("202612%02d-000000" % (10 + i))
            d.mkdir()
            (d / "payload.bin").write_bytes(b"B" * 4096)
            age_h = 0.5 + (count - 1 - i) * 0.5
            age_path(d, age_h / 24.0, now=self.now)
            age_path(d / "payload.bin", age_h / 24.0, now=self.now)
            paths.append(d)
        (self.backups / "SETTLED-SESSIONS-MIGRATED").write_text(
            "settled-sessions-migrated: test\n", encoding="utf-8")
        return paths

    def make_merged_session_git(self, snapshots=10):
        repo = self.tmp / "repo"
        repo.mkdir()
        run_git(repo, "init", "-b", "main")
        (repo / "f.txt").write_text("base\n", encoding="utf-8")
        run_git(repo, "add", "f.txt")
        run_git(repo, "commit", "-m", "base")
        run_git(repo, "branch", "fix/merged")
        merged_head = subprocess.check_output(
            ["git", "-C", str(repo), "rev-parse", "fix/merged"],
            text=True).strip()
        hist = self.gitroot / "sid-merged"
        hist.mkdir(parents=True)
        old_at = int(self.now - 10 * 86400)
        paths = []
        for i in range(snapshots):
            p = hist / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps({
                "version": 2, "sid": "sid-merged", "trace": "t-merged",
                "at": old_at + i, "dirty": False,
                "repos": [{"path": str(repo), "head": merged_head,
                           "branch": "fix/merged", "dirty": False}],
            }), encoding="utf-8")
            age_path(p, 10 - i * 0.1, now=self.now)
            paths.append(p)
        return repo, paths

    def test_over_limit_dryrun_apply_reconcile_and_manifest(self):
        backups = self.make_backups(5)
        _repo, snapshots = self.make_merged_session_git(10)
        manifest = self.tmp / "apply-manifest.json"
        before = tree_digest(self.tree)

        proc, ev = self.run_tool("--disk-free-gib", "8.0",
                                 "--manifest", str(manifest))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(tree_digest(self.tree), before)
        self.assertFalse(manifest.exists(),
                         "dry-run must not write the apply manifest")
        s = summary(ev)
        self.assertEqual(s.get("mode"), "dry-run")
        self.assertEqual(s.get("escape"), "off")
        dry_candidates = {
            e["path"]: e for e in items(ev)
            if e.get("action") not in (None, "skip")
        }
        expected_backups = {str(p) for p in backups[:2]}
        expected_git = {str(p) for p in snapshots[:2]}
        self.assertEqual(set(dry_candidates), expected_backups | expected_git)
        predicted = int(s.get("reclaimed_bytes"))
        self.assertGreater(predicted, 0)

        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK,
            "--manifest", str(manifest))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s2 = summary(ev)
        self.assertEqual(s2.get("mode"), "apply")
        self.assertEqual(s2.get("apply_gate"), "passed")
        self.assertEqual(int(s2.get("reclaimed_bytes")), predicted,
                         "dry-run and apply must select the same plan")
        applied = {
            e["path"]: e for e in items(ev)
            if e.get("event") == "item" and e.get("applied") is True
        }
        self.assertEqual(set(applied), set(dry_candidates))
        for path, dry in dry_candidates.items():
            self.assertEqual(int(applied[path]["bytes"]),
                             int(dry["bytes"]), path)
        for p in backups[:2]:
            self.assertFalse(p.exists(), "oldest backups over cap deleted")
        for p in backups[2:]:
            self.assertTrue(p.exists(), "newest 3 backups kept")
        for p in snapshots[:2]:
            self.assertFalse(p.exists(), "oldest session-git over cap deleted")
        for p in snapshots[2:]:
            self.assertTrue(p.exists(), "newest 8 snapshots kept")

        self.assertTrue(manifest.exists())
        self.assertEqual(manifest.stat().st_mode & 0o777, 0o600)
        doc = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertEqual(doc.get("schema"), MANIFEST_SCHEMA)
        self.assertEqual(doc.get("mode"), "apply")
        self.assertEqual(doc.get("tier"), "critical")
        self.assertTrue(doc.get("regenerable_only"))
        self.assertEqual(doc.get("reclaimed_bytes"), predicted)
        self.assertEqual(doc.get("planned_reclaimed_bytes"), predicted)
        self.assertEqual(doc.get("deleted_count"), len(dry_candidates))
        deleted = {e["path"]: e for e in doc.get("deleted", [])}
        self.assertEqual(set(deleted), set(dry_candidates))
        for path, entry in deleted.items():
            self.assertEqual(entry.get("bytes"),
                             int(dry_candidates[path]["bytes"]))
            self.assertTrue(entry.get("reason"), entry)
            self.assertTrue(entry.get("regenerable"), entry)
            rb = entry.get("rollback") or {}
            self.assertTrue(rb.get("instructions"), entry)
            self.assertTrue(rb.get("kind"), entry)
            self.assertTrue(rb.get("regenerable"), entry)
        top_rb = doc.get("rollback") or {}
        self.assertTrue(top_rb.get("instructions"))
        self.assertIn("BRIDGE_DISK_RETENTION_DISABLED",
                      json.dumps(top_rb))
        self.assertIn("--exit-schedule", json.dumps(top_rb))

        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK,
            "--manifest", str(manifest))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s3 = summary(ev)
        self.assertEqual(s3.get("reclaimed_bytes"), 0)
        self.assertEqual(s3.get("actions"), 0)
        doc2 = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertEqual(doc2.get("deleted_count"), 0)
        self.assertEqual(doc2.get("deleted"), [])

    def test_retention_period_boundaries_and_inflight_skips(self):
        old_settled = write_transcript(
            self.tr / "old-settled.jsonl", age_days=20, now=self.now)
        old_bytes = old_settled.read_bytes()
        too_recent = write_transcript(
            self.tr / "too-recent.jsonl", age_days=1, now=self.now)
        between = write_transcript(
            self.tr / "between-guard-and-retention.jsonl",
            age_days=10, now=self.now)
        unsettled = write_transcript(
            self.tr / "old-unsettled.jsonl", kind="progress",
            age_days=20, now=self.now)
        malformed = write_transcript(
            self.tr / "old-malformed.jsonl", age_days=20, now=self.now,
            malformed_tail=True)
        expired_gz = write_gz(
            self.tr / "expired-91d.jsonl.gz", b'{"kind":"turn_end"}\n' * 80,
            91, self.now, index_path=self.idx)
        retained_gz = write_gz(
            self.tr / "retained-89d.jsonl.gz", b'{"kind":"turn_end"}\n' * 80,
            89, self.now, index_path=self.idx)
        noindex_gz = write_gz(
            self.tr / "no-index-100d.jsonl.gz",
            b'{"kind":"turn_end"}\n' * 80, 100, self.now,
            include_index=False)
        corrupt_gz = write_gz(
            self.tr / "corrupt-100d.jsonl.gz", b'{"kind":"turn_end"}\n' * 80,
            100, self.now, index_path=self.idx, bytes_in=999999)
        before = tree_digest(self.tree)

        proc, ev = self.run_tool("--disk-free-gib", "8.0")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(tree_digest(self.tree), before)
        s = summary(ev)
        by_path = {e["path"]: e for e in items(ev)}
        self.assertEqual(by_path[str(old_settled)]["action"], "archive")
        self.assertEqual(by_path[str(expired_gz)]["action"],
                         "delete-expired-archive")
        for path, token in (
                (too_recent, "in-flight-recent-mtime"),
                (between, "in-flight-recent-mtime"),
                (unsettled, "skip-inflight"),
                (malformed, "skip-inflight"),
                (retained_gz, "archive-retention-not-expired"),
                (noindex_gz, "archive-index-missing"),
                (corrupt_gz, "archive-verify-failed")):
            self.assertEqual(by_path[str(path)]["action"], "skip", path)
            self.assertIn(token, by_path[str(path)]["reason"], path)
        dry_selected = {
            e["path"]: e for e in items(ev)
            if e.get("action") not in (None, "skip")
        }
        self.assertEqual(set(dry_selected),
                         {str(old_settled), str(expired_gz)})
        predicted = int(s["reclaimed_bytes"])

        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s2 = summary(ev)
        self.assertEqual(s2.get("mode"), "apply")
        self.assertEqual(int(s2["reclaimed_bytes"]), predicted,
                         "dry-run and apply must use the same criteria")
        self.assertFalse(old_settled.exists())
        self.assertFalse(expired_gz.exists())
        gz = Path(str(old_settled) + ".gz")
        self.assertTrue(gz.exists())
        with gzip.open(gz, "rb") as fh:
            self.assertEqual(fh.read(), old_bytes)
        for path in (too_recent, between, unsettled, malformed,
                     retained_gz, noindex_gz, corrupt_gz):
            self.assertTrue(path.exists(), "protected file deleted: %s" % path)
        default_manifest = self.state.parent / (
            "disk-retention-apply-manifest.json")
        self.assertTrue(default_manifest.exists())
        doc = json.loads(default_manifest.read_text(encoding="utf-8"))
        self.assertEqual(doc.get("schema"), MANIFEST_SCHEMA)
        deleted = {e["path"]: e for e in doc.get("deleted", [])}
        self.assertEqual(set(deleted), set(dry_selected))
        self.assertEqual(deleted[str(expired_gz)]["rollback"]["kind"],
                         "restore-expired-archive")
        self.assertEqual(deleted[str(old_settled)]["rollback"]["kind"],
                         "restore-archive")

    def test_inflight_and_uncertain_never_deleted(self):
        fresh = write_transcript(
            self.tr / "fresh.jsonl", age_days=0.1, now=self.now)
        unsettled = write_transcript(
            self.tr / "unsettled.jsonl", kind="progress",
            age_days=20, now=self.now)
        malformed = write_transcript(
            self.tr / "malformed.jsonl", age_days=20, now=self.now,
            malformed_tail=True)
        backups = self.make_backups(1)
        dirty_dir = self.gitroot / "sid-dirty"
        dirty_dir.mkdir(parents=True)
        dirty_paths = []
        old_at = int(self.now - 10 * 86400)
        for i in range(2):
            p = dirty_dir / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps({
                "version": 2, "sid": "sid-dirty", "trace": "t-dirty",
                "at": old_at + i, "dirty": True, "repos": [],
            }), encoding="utf-8")
            age_path(p, 10 - i * 0.1, now=self.now)
            dirty_paths.append(p)
        unsettled_lane = lane_fixture(
            self.lane_inbox, "lane-start-old", ["start"], 100, self.now)
        gap_lane = lane_fixture(
            self.lane_inbox, "lane-gap-old", ["start", "done"], 100,
            self.now, skip_seq=2)
        recent_lane = lane_fixture(
            self.lane_inbox, "lane-done-recent", ["start", "done"], 1,
            self.now)
        alert_lane = lane_fixture(
            self.lane_inbox, "disk-watermark-alerts", ["start", "done"],
            100, self.now)
        before = tree_digest(self.tree)
        manifest = self.tmp / "protected-manifest.json"

        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK,
            "--manifest", str(manifest))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(tree_digest(self.tree), before,
                         "apply must not touch in-flight/uncertain data")
        s = summary(ev)
        self.assertEqual(s.get("actions"), 0, s)
        self.assertEqual(s.get("reclaimed_bytes"), 0, s)
        by_path = {e["path"]: e for e in items(ev)}
        self.assertIn("in-flight-recent-mtime",
                      by_path[str(fresh)]["reason"])
        self.assertIn("skip-inflight", by_path[str(unsettled)]["reason"])
        self.assertIn("skip-inflight", by_path[str(malformed)]["reason"])
        self.assertIn("protected-newest-or-latest",
                      by_path[str(backups[0])]["reason"])
        for p in dirty_paths:
            self.assertTrue(p.exists())
            self.assertIn("keep-inflight-session:dirty",
                          by_path[str(p)]["reason"])
        for lane, token in (
                (unsettled_lane, "unsettled-lane"),
                (gap_lane, "uncertain-incomplete-lane"),
                (recent_lane, "recent-done"),
                (alert_lane, "alert-lane")):
            self.assertTrue(lane.exists(), lane)
            self.assertIn(token, by_path[str(lane)]["reason"], lane)
        self.assertTrue(fresh.exists() and unsettled.exists()
                        and malformed.exists())
        doc = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertEqual(doc.get("deleted"), [])
        self.assertEqual(doc.get("failed"), [])

    def test_regenerable_guard_blocks_unknown_and_protected_paths(self):
        policy_doc = json.loads(POLICY.read_text(encoding="utf-8"))
        self.assertEqual(
            (policy_doc.get("apply_manifest") or {}).get("schema"),
            MANIFEST_SCHEMA)
        self.assertTrue(
            (policy_doc.get("apply_manifest") or {}).get("regenerable_only"))
        old_settled = write_transcript(
            self.tr / "allowed.jsonl", age_days=20, now=self.now)
        unknown_bin = self.tr / "keep-unknown.bin"
        unknown_bin.write_bytes(b"not-regenerable")
        age_path(unknown_bin, 30, now=self.now)
        unknown_txt = self.tree / "README.keep"
        unknown_txt.write_text("keep\n", encoding="utf-8")
        self.backups.mkdir(parents=True, exist_ok=True)
        backup_unknown = self.backups / "not-a-backup.txt"
        backup_unknown.write_text("keep\n", encoding="utf-8")
        self.gitroot.mkdir(parents=True, exist_ok=True)
        git_unknown = self.gitroot / "notes.txt"
        git_unknown.write_text("keep\n", encoding="utf-8")
        manifest = self.tmp / "guard-manifest.json"

        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK,
            "--manifest", str(manifest))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertFalse(old_settled.exists())
        for p in (unknown_bin, unknown_txt, backup_unknown, git_unknown):
            self.assertTrue(p.exists(), "unknown data deleted: %s" % p)
        doc = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertTrue(doc.get("regenerable_only"))
        self.assertTrue(doc.get("deleted"))
        for entry in doc["deleted"]:
            self.assertTrue(entry.get("regenerable"), entry)
            self.assertTrue((entry.get("rollback") or {}).get("instructions"))

        spec = importlib.util.spec_from_file_location(
            "disk_retention_r2_mod", str(TOOL))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        policy = json.loads(self.policy.read_text(encoding="utf-8"))
        roots = {
            "transcripts": str(self.tr),
            "pi": str(self.pi),
            "backups": str(self.backups),
            "session_git": str(self.gitroot),
            "lane_inbox": str(self.lane_inbox),
            "bridge_db": str(self.tree / "bridge.db"),
            "index": str(self.idx),
            "manifest": str(manifest),
        }
        guard_file = write_transcript(
            self.tr / "guard-check.jsonl", age_days=20, now=self.now)
        valid = {
            "op": "transcript_archive", "action": "archive",
            "data_class": "transcripts", "path": str(guard_file),
            "meta": {"root": str(self.tr)},
        }
        ok, why, rule = mod._validate_apply_item(valid, roots, policy)
        self.assertTrue(ok, why)
        self.assertTrue(rule.get("regenerable"))
        self.assertEqual(
            set((policy_doc.get("apply_manifest") or {}).get("allowlist", [])),
            set(mod.APPLY_RULES.keys()))
        for mutate, token in (
                ({"op": "rm_rf"}, "op-not-allowlisted"),
                ({"data_class": "session-backups"}, "data-class-mismatch"),
                ({"action": "delete-expired-archive"}, "action-mismatch"),
                ({"path": str(self.tmp / "outside.jsonl")}, "outside-root"),
                ({"op": "delete_session_git",
                  "action": "reclaim-session-git",
                  "data_class": "session-git",
                  "path": str(self.tmp / "outside-snapshot.json")},
                 "outside-root")):
            bad = dict(valid)
            bad.update(mutate)
            ok, why, _rule = mod._validate_apply_item(bad, roots, policy)
            self.assertFalse(ok, (mutate, why))
            self.assertIn(token, why)
        link = self.tr / "link.jsonl"
        os.symlink(str(unknown_bin), link)
        bad = dict(valid)
        bad["path"] = str(link)
        ok, why, _rule = mod._validate_apply_item(bad, roots, policy)
        self.assertFalse(ok)
        self.assertIn("symlink", why)
        protected_root = self.tmp / ".local" / ".codeg" / "acp-transcripts"
        protected_file = protected_root / "agent" / "protected.jsonl"
        write_transcript(protected_file, age_days=30, now=self.now)
        prot_roots = dict(roots)
        prot_roots["transcripts"] = str(protected_root)
        prot_item = dict(valid)
        prot_item["path"] = str(protected_file)
        prot_item["meta"] = {"root": str(protected_root)}
        prot_policy = json.loads(POLICY.read_text(encoding="utf-8"))
        prot_policy.setdefault("protection", {})["codeg_data_paths"] = [
            str(self.tmp / ".local" / ".codeg")]
        protection = mod._protected_allowlist(prot_policy, str(POLICY))
        ok, why, _rule = mod._validate_apply_item(
            prot_item, prot_roots, policy, protection)
        self.assertFalse(ok)
        self.assertIn("protected-path", why)

    def test_default_dryrun_escape_off_and_zero_write_blocks(self):
        old_settled = write_transcript(
            self.tr / "old.jsonl", age_days=20, now=self.now)
        policy_doc = json.loads(POLICY.read_text(encoding="utf-8"))
        self.assertTrue(policy_doc["defaults"]["dry_run"])
        self.assertTrue(policy_doc["apply_gate"]["ack"])
        self.assertEqual(policy_doc["defaults"]["escape_env"],
                         "BRIDGE_DISK_RETENTION_DISABLED")
        before = tree_digest(self.tree)
        manifest = self.tmp / "dry-manifest.json"
        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--manifest", str(manifest),
            "--heartbeat", str(self.heartbeat))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s = summary(ev)
        self.assertEqual(s.get("mode"), "dry-run")
        self.assertEqual(s.get("escape"), "off")
        self.assertFalse(s.get("halted"))
        self.assertEqual(s.get("apply_gate"), "not-requested")
        self.assertEqual(tree_digest(self.tree), before)
        self.assertTrue(old_settled.exists())
        self.assertFalse(manifest.exists(),
                         "default dry-run must not write apply manifest")

        esc_manifest = self.tmp / "esc-manifest.json"
        esc_state = self.tmp / "esc-state.json"
        esc_heartbeat = self.tmp / "esc-heartbeat.json"
        esc_lock = self.tmp / "esc.lock"
        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK,
            "--manifest", str(esc_manifest), "--state", str(esc_state),
            "--heartbeat", str(esc_heartbeat), "--lock", str(esc_lock),
            env={"BRIDGE_DISK_RETENTION_DISABLED": "1"})
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s = summary(ev)
        self.assertEqual(s.get("escape"), "on")
        self.assertTrue(s.get("halted"))
        self.assertEqual(s.get("writes"), 0)
        self.assertEqual(tree_digest(self.tree), before)
        for p in (esc_manifest, esc_state, esc_heartbeat, esc_lock):
            self.assertFalse(p.exists(), "escape wrote %s" % p)

        gate_manifest = self.tmp / "gate-manifest.json"
        gate_state = self.tmp / "gate-state.json"
        gate_heartbeat = self.tmp / "gate-heartbeat.json"
        gate_lock = self.tmp / "gate.lock"
        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", "wrong",
            "--manifest", str(gate_manifest), "--state", str(gate_state),
            "--heartbeat", str(gate_heartbeat), "--lock", str(gate_lock))
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        s = summary(ev)
        self.assertEqual(s.get("apply_gate"), "blocked")
        self.assertEqual(s.get("reclaimed_bytes"), 0)
        self.assertEqual(tree_digest(self.tree), before)
        for p in (gate_manifest, gate_state, gate_heartbeat, gate_lock):
            self.assertFalse(p.exists(), "blocked apply wrote %s" % p)

    def test_apply_refuses_unwritable_manifest_before_deletes(self):
        old_settled = write_transcript(
            self.tr / "old.jsonl", age_days=20, now=self.now)
        manifest_dir = self.tmp / "manifest-is-a-dir"
        manifest_dir.mkdir()
        before = tree_digest(self.tree)
        proc, ev = self.run_tool(
            "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK,
            "--manifest", str(manifest_dir))
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(tree_digest(self.tree), before)
        self.assertTrue(old_settled.exists(),
                        "manifest failure must not delete data")
        s = summary(ev)
        self.assertEqual(s.get("skipped"), "manifest-preflight-failed")
        self.assertFalse(s.get("manifest_written"))
        self.assertTrue(any(e.get("event") == "error" and
                            "manifest" in str(e.get("error"))
                            for e in ev), ev)

    def test_wrapper_apply_manifest_evidence_and_hash(self):
        backups = self.make_backups(5)
        manifest = self.tmp / "wrapper-manifest.json"
        evidence = self.tmp / "wrapper-evidence.json"
        cmd = [sys.executable, str(WRAPPER),
               "--config", str(self.policy), "--root", str(self.tree),
               "--index", str(self.idx), "--lock", str(self.lock),
               "--state", str(self.state), "--heartbeat", str(self.heartbeat),
               "--df-path", str(self.tmp),
               "--lane-inbox-root", str(self.alert_inbox),
               "--disabled-file", str(self.disabled_file),
               "--no-alert", "--now", str(self.now),
               "--skip-images", "--evidence", str(evidence),
               "--manifest", str(manifest),
               "--disk-free-gib", "8.0", "--apply", "--apply-ack", ACK]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True,
                              env=self.base_env, check=False)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(manifest.exists())
        doc = json.loads(evidence.read_text(encoding="utf-8"))
        self.assertEqual(doc.get("mode"), "apply")
        mi = doc.get("manifest") or {}
        self.assertEqual(mi.get("path"), str(manifest))
        self.assertEqual(mi.get("schema"), MANIFEST_SCHEMA)
        self.assertTrue(mi.get("written"))
        self.assertEqual(
            mi.get("sha256"),
            hashlib.sha256(manifest.read_bytes()).hexdigest())
        self.assertTrue(all(p.exists() for p in backups[2:]))
        self.assertFalse(backups[0].exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
