#!/usr/bin/python3
"""Acceptance: session-git prune must make progress in the production shape.

Production shape (read-only control-plane evidence 2026-12-23):
  * ~/.local/state/bridge/session-git has thousands of per-session history
    dirs and root <trace>.json latest files;
  * snapshot repos[].path points at executor isolation dirs
    (/tmp/lane-*, /work/<lane>-*) that no longer exist on the control plane;
  * history dirs are days old and idle.

Today the classifier returns uncertain-repo-missing for every one of those
files, so nothing is ever reclaimed and the directory grows without bound.
This script is RED before the fix and GREEN after it:

  python3 deploy/test_session_git_prune_acceptance.py

It additionally performs one apply round on the isolated temp tree and checks
idempotence, newest-per-session/in-flight/dirty/malformed protection.
"""
import hashlib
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
POLICY = HERE / "disk-retention-policy.json"
APPLY_ACK = "keeper-reviewed-dryrun"
MISSING_REPO = "/tmp/lane-gone-0903"


def age_path(path, days):
    ts = time.time() - days * 86400
    os.utime(path, (ts, ts))


def tree_digest(root):
    h = hashlib.sha256()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            p = Path(dirpath) / name
            h.update(str(p.relative_to(root)).encode())
            h.update(b"F" + p.read_bytes())
    return h.hexdigest()


def snapshot_doc(sid, trace, at, dirty=False, repo=MISSING_REPO,
                 head="a" * 40):
    return {
        "version": 2, "sid": sid, "trace": trace, "at": at,
        "dirty": dirty,
        "repos": [{"path": repo, "head": head,
                   "branch": "fix/acceptance", "dirty": dirty}],
    }


class SessionGitPruneAcceptance(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="sg-accept-")
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.tree = self.tmp / "tree"
        self.gitroot = self.tree / "session-git"
        self.gitroot.mkdir(parents=True)
        self.idx = self.tmp / "archive-index.jsonl"
        self.lock = self.tmp / "retention.lock"
        self.state = self.tmp / "retention-state.json"
        self.old = int(time.time() - 10 * 86400)
        self.very_old = int(time.time() - 40 * 86400)

        # Old idle session: executor repo path is gone from control plane.
        self.old_dir = self.gitroot / "sid-old"
        self.old_dir.mkdir()
        self.old_hist = []
        for i in range(8):
            p = self.old_dir / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps(snapshot_doc("sid-old", "t-old",
                                                self.old + i)))
            age_path(p, 10 - i * 0.01)
            self.old_hist.append(p)
        self.old_latest = self.gitroot / "t-old.json"
        self.old_latest.write_text(json.dumps(
            snapshot_doc("sid-old", "t-old", self.old)))
        age_path(self.old_latest, 10)

        # In-flight session: newest snapshot is recent.
        self.inflight_dir = self.gitroot / "sid-inflight"
        self.inflight_dir.mkdir()
        self.inflight_hist = []
        for i in range(8):
            p = self.inflight_dir / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps(snapshot_doc("sid-inflight", "t-inflight",
                                                int(time.time()))))
            age_path(p, 10 if i < 7 else 1.0 / 24)
            self.inflight_hist.append(p)

        # Dirty session: newest snapshot has a dirty worktree.
        self.dirty_dir = self.gitroot / "sid-dirty"
        self.dirty_dir.mkdir()
        self.dirty_hist = []
        for i in range(8):
            p = self.dirty_dir / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps(snapshot_doc(
                "sid-dirty", "t-dirty", self.old + i, dirty=(i == 7))))
            age_path(p, 10)
            self.dirty_hist.append(p)

        # Malformed newest: cannot reason about the session -> keep it all.
        self.malformed_dir = self.gitroot / "sid-malformed"
        self.malformed_dir.mkdir()
        self.malformed_hist = []
        for i in range(8):
            p = self.malformed_dir / ("snapshot-%020d.json" % i)
            if i == 7:
                p.write_text("{not-json")
            else:
                p.write_text(json.dumps(snapshot_doc(
                    "sid-malformed", "t-malformed", self.old + i)))
            age_path(p, 10)
            self.malformed_hist.append(p)

        # Missing/malformed head on source-gone rows: cannot prove the
        # snapshot is a safe recovery point, so every bad-head row is kept.
        self.bad_head_dir = self.gitroot / "sid-bad-head"
        self.bad_head_dir.mkdir()
        self.bad_head_hist = []
        for i in range(10):
            head = "" if i == 0 else ("not-a-sha" if i == 1 else "a" * 40)
            p = self.bad_head_dir / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps(snapshot_doc(
                "sid-bad-head", "t-bad-head", self.old + i, head=head)))
            age_path(p, 10)
            self.bad_head_hist.append(p)

        # Repo-level dirty on an old source-gone row (outside the newest-8
        # contiguous protection): dirty is never a pruning candidate.
        self.dirty_repo_dir = self.gitroot / "sid-dirty-repo"
        self.dirty_repo_dir.mkdir()
        self.dirty_repo_hist = []
        for i in range(10):
            p = self.dirty_repo_dir / ("snapshot-%020d.json" % i)
            doc = snapshot_doc("sid-dirty-repo", "t-dirty-repo",
                               self.old + i)
            if i == 0:
                # Doc-level dirty stays false: exercise the repo row check.
                doc["repos"][0]["dirty"] = True
            p.write_text(json.dumps(doc))
            age_path(p, 10)
            self.dirty_repo_hist.append(p)

        # Expired session: idle far beyond the session retention window.
        self.expired_dir = self.gitroot / "sid-expired"
        self.expired_dir.mkdir()
        self.expired_hist = []
        for i in range(5):
            p = self.expired_dir / ("snapshot-%020d.json" % i)
            p.write_text(json.dumps(snapshot_doc("sid-expired", "t-expired",
                                                self.very_old + i)))
            age_path(p, 40)
            self.expired_hist.append(p)
        self.expired_latest = self.gitroot / "t-expired.json"
        self.expired_latest.write_text(json.dumps(
            snapshot_doc("sid-expired", "t-expired", self.very_old + 4)))
        age_path(self.expired_latest, 40)

    def policy_with(self, **session_git):
        doc = json.loads(POLICY.read_text(encoding="utf-8"))
        doc.setdefault("session_git", {}).update(session_git)
        path = self.tmp / ("policy-%d.json" % len(list(self.tmp.glob(
            "policy-*.json"))))
        path.write_text(json.dumps(doc), encoding="utf-8")
        return path

    def run_tool(self, *extra, policy=None, env=None, session_git_root=None):
        cmd = [sys.executable, str(TOOL),
               "--root", str(self.tree),
               "--config", str(policy or POLICY),
               "--index", str(self.idx),
               "--lock", str(self.lock),
               "--state", str(self.state),
               "--now", str(time.time())] + list(extra)
        if session_git_root is not None:
            cmd += ["--session-git-root", str(session_git_root)]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True,
                              env=env, check=False)
        events = []
        for line in proc.stdout.splitlines():
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
        return proc, events

    @staticmethod
    def candidates(events):
        return {e["path"]: e for e in events
                if e.get("event") == "item"
                and e.get("data_class") == "session-git"
                and e.get("action") == "reclaim-session-git"}

    @staticmethod
    def summary(events):
        found = [e for e in events if e.get("event") == "summary"]
        return found[-1] if found else {}

    def dry_run(self):
        proc, events = self.run_tool("--disk-free-gib", "5")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return self.candidates(events), self.summary(events)

    def test_missing_or_malformed_head_is_never_pruned(self):
        cand, _ = self.dry_run()
        for p in self.bad_head_hist[:2]:
            self.assertNotIn(str(p), cand,
                             "missing/malformed head must be kept: %s" % p)

    def test_repo_dirty_is_never_pruned(self):
        cand, _ = self.dry_run()
        p = self.dirty_repo_hist[0]  # oldest row carries repo dirty=true
        self.assertNotIn(str(p), cand, "dirty repo row must be kept: %s" % p)

    def test_expired_session_keeps_newest_recovery_point(self):
        cand, _ = self.dry_run()
        self.assertNotIn(str(self.expired_hist[-1]), cand,
                         "newest recovery point must survive expiry")
        expected = {str(p) for p in self.expired_hist[:-1]}
        expected.add(str(self.expired_latest))
        self.assertEqual(set(cand) & expected, expected)

    def test_production_shape_prunes_without_losing_recovery_point(self):
        before = tree_digest(self.tree)
        proc, events = self.run_tool("--disk-free-gib", "5")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(tree_digest(self.tree), before,
                         "dry-run must not mutate the tree")
        cand = self.candidates(events)
        s = self.summary(events)
        self.assertEqual(s.get("tier"), "critical")

        # Machine-readable counters are emitted on a cold start (no state).
        sg = s.get("session_git") or {}
        self.assertGreater(sg.get("files", 0), 0, sg)
        self.assertGreater(sg.get("bytes", 0), 0, sg)
        self.assertGreater(sg.get("candidate_files", 0), 0, sg)
        self.assertGreater(sg.get("protected_files", 0), 0, sg)
        self.assertGreater(sg.get("source_gone_files", 0), 0, sg)

        # Old idle source-gone session: every history file except the newest
        # recovery point, and the redundant root latest, are reclaimable.
        expected_old = {str(p) for p in self.old_hist[:-1]}
        expected_old.add(str(self.old_latest))
        self.assertEqual(set(cand) & expected_old, expected_old,
                         "old source-gone snapshots were not pruned: %s"
                         % sorted(set(expected_old) - set(cand)))
        self.assertNotIn(str(self.old_hist[-1]), cand,
                         "newest recovery point must be protected")
        self.assertIn("source-gone", cand[str(self.old_hist[0])]["reason"])

        # In-flight / dirty / malformed sessions are fully protected.
        for protected in (self.inflight_hist, self.dirty_hist,
                          self.malformed_hist):
            for p in protected:
                self.assertNotIn(str(p), cand)

        # Missing or malformed head is not provably source-gone: keep it,
        # even when it is outside the newest-8 contiguous protection.
        for p in self.bad_head_hist[:2]:
            self.assertNotIn(str(p), cand,
                             "missing/malformed head must be kept: %s" % p)

        # Repo-level dirty rows are never candidates.
        p = self.dirty_repo_hist[0]
        self.assertNotIn(str(p), cand, "dirty repo row must be kept: %s" % p)

        # Session beyond the retention window: older history + latest, but
        # never the newest recovery point.
        self.assertNotIn(str(self.expired_hist[-1]), cand,
                         "newest recovery point must survive expiry")
        expected_expired = {str(p) for p in self.expired_hist[:-1]}
        expected_expired.add(str(self.expired_latest))
        self.assertEqual(set(cand) & expected_expired, expected_expired)

        predicted = s.get("reclaimed_bytes", 0)
        self.assertGreater(predicted, 0)
        if os.environ.get("SG_ACCEPT_EVIDENCE"):
            print("DRY_RUN_SUMMARY " + json.dumps({
                "mode": s.get("mode"), "tier": s.get("tier"),
                "actions": s.get("actions"),
                "reclaimed_bytes": predicted,
                "session_git": (s.get("retention") or {}).get("session_git"),
                "candidates": len(cand),
                "candidate_reasons": sorted({e["reason"].split(":")[0]
                                             for e in cand.values()}),
            }, sort_keys=True))

        # One apply round on the isolated tree, then idempotence.
        proc, events2 = self.run_tool("--disk-free-gib", "5", "--apply",
                                      "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s2 = self.summary(events2)
        self.assertEqual(s2.get("reclaimed_bytes"), predicted,
                         "inventory bytes must match the apply round")
        self.assertFalse(self.old_hist[0].exists())
        self.assertTrue(self.old_hist[-1].exists())
        self.assertFalse(self.old_latest.exists())
        self.assertFalse(any(p.exists() for p in self.expired_hist[:-1]))
        self.assertTrue(self.expired_hist[-1].exists(),
                        "newest recovery point must survive expiry")
        self.assertFalse(self.expired_latest.exists())
        for protected in (self.inflight_hist, self.dirty_hist,
                          self.malformed_hist):
            self.assertTrue(all(p.exists() for p in protected))

        proc, events3 = self.run_tool("--disk-free-gib", "5", "--apply",
                                      "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.summary(events3).get("reclaimed_bytes"), 0)
        self.assertEqual(self.summary(events3).get("actions"), 0)

    def test_size_gate_keeps_newest_and_honors_history_budget(self):
        repo = self.tmp / "repo"
        repo.mkdir()

        def git(*args):
            subprocess.run(["git", "-C", str(repo)] + list(args),
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           check=True)

        git("init", "-b", "main")
        git("config", "user.email", "acceptance@example.invalid")
        git("config", "user.name", "acceptance")
        (repo / "f").write_text("x\n")
        git("add", "f")
        git("commit", "-m", "base")
        head = subprocess.check_output(
            ["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()
        sid = "sid-visible"
        sgroot = self.tmp / "sg-size"
        sgroot.mkdir()
        for i in range(6):
            p = sgroot / sid / ("snapshot-%020d.json" % i)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps({
                "version": 2, "sid": sid, "trace": "t-visible",
                "at": int(time.time() - (100 - i) * 3600), "dirty": False,
                "repos": [{"path": str(repo), "head": head,
                           "branch": "main", "dirty": False}],
            }), encoding="utf-8")
            p.write_bytes(p.read_bytes() + b" " * 900)
            age_path(p, (100 - i) / 24.0)
        policy = self.policy_with(history_max_bytes=2500, keep_per_session=8)
        proc, events = self.run_tool("--disk-free-gib", "5", policy=policy,
                                     session_git_root=sgroot)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        sg = self.summary(events).get("session_git") or {}
        # 1KiB newest + 1KiB second fit; the third would exceed 2500 bytes.
        self.assertEqual(sg.get("protected_files"), 2, sg)
        self.assertGreaterEqual(sg.get("candidate_files", 0), 4, sg)

    def test_escape_switch_halts_apply_with_zero_writes(self):
        sid = "sid-escape"
        for i in range(4):
            p = self.gitroot / sid / ("snapshot-%020d.json" % i)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(snapshot_doc(
                sid, "t-escape", self.old + i)))
            age_path(p, 10)
        before = tree_digest(self.tree)
        env = dict(os.environ, BRIDGE_DISK_RETENTION_DISABLED="1")
        proc, events = self.run_tool("--disk-free-gib", "5", "--apply",
                                     "--apply-ack", APPLY_ACK, env=env)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        s = self.summary(events)
        self.assertEqual(s.get("escape"), "on")
        self.assertTrue(s.get("halted"), s)
        self.assertEqual(s.get("reclaimed_bytes"), 0)
        self.assertEqual(tree_digest(self.tree), before)
        for name in (self.idx, self.lock, self.state):
            self.assertFalse(name.exists(), name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
