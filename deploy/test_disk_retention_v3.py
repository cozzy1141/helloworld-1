#!/usr/bin/python3
"""v3 session-git dedup+zstd retention tests for deploy/disk-retention.py.

Format (cmd/acp-remote/session_git_snapshot.go, flag
BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD=on): history ref files
<sid>/snapshot-<n>.json and the root latest <trace>.json hold
{"v":3,"enc":"zstd","ref":<sha256 hex>,"at":...,"sid":...,"trace":...};
the payload (canonical snapshot JSON with at=0) lives compressed at
<sid>/objects/<ref>.json.zst.  Retention must classify refs through the
decoded object, delete an object only when no surviving ref/latest points
at it, reclaim orphan objects under the same settled rules, and count
object bytes in the per-session history byte budget.

Fail-first: before the fix, refs classify as uncertain-no-repo-metadata
and objects/ is never scanned, so candidates == 0 and nothing is reclaimed.
"""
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
POLICY = HERE / "disk-retention-policy.json"
APPLY_ACK = "keeper-reviewed-dryrun"
HEAD = "a" * 40


def zstd_compress(data):
    try:
        import zstandard
        return zstandard.ZstdCompressor().compress(data)
    except Exception:
        proc = subprocess.run(["zstd", "-q", "-c"], input=data,
                              stdout=subprocess.PIPE, check=True)
        return proc.stdout


def have_zstd():
    try:
        import zstandard  # noqa: F401
        return True
    except Exception:
        return shutil.which("zstd") is not None


def age_path(path, days):
    ts = time.time() - days * 86400
    os.utime(path, (ts, ts))


class V3Fixture:
    """Builds v3 refs/objects the way writeDedupZstdGitSnapshot does."""

    def __init__(self, gitroot, sid, trace):
        self.dir = gitroot / sid
        self.objects = self.dir / "objects"
        self.objects.mkdir(parents=True)
        self.sid = sid
        self.trace = trace
        self.gitroot = gitroot

    def write_object(self, payload):
        raw = json.dumps(payload, sort_keys=True).encode()
        ref = hashlib.sha256(raw).hexdigest()
        path = self.objects / (ref + ".json.zst")
        if not path.exists():
            path.write_bytes(zstd_compress(raw))
        return ref, path

    def write_ref(self, name, ref, at, age_days, latest=False):
        doc = {"v": 3, "enc": "zstd", "ref": ref, "at": int(at),
               "raw_bytes": 0, "stored_bytes": 0,
               "trace": self.trace, "sid": self.sid}
        path = (self.gitroot / (self.trace + ".json")) if latest \
            else (self.dir / name)
        path.write_text(json.dumps(doc) + "\n")
        age_path(path, age_days)
        return path


def source_gone_payload(marker, dirty=False):
    return {"version": 2, "sid": "", "trace": "", "at": 0, "dirty": dirty,
            "diff": marker,
            "repos": [{"path": "/tmp/lane-gone-%s" % marker, "head": HEAD,
                       "branch": "fix/x", "dirty": dirty}]}


@unittest.skipUnless(have_zstd(), "needs zstandard module or zstd CLI")
class DiskRetentionV3Test(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="disk-retention-v3-")
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.tree = self.tmp / "tree"
        self.gitroot = self.tree / "session-git"
        self.gitroot.mkdir(parents=True)
        self.idx = self.tmp / "archive-index.jsonl"
        self.lock = self.tmp / "disk-retention.lock"
        self.state = self.tmp / "disk-retention-state.json"
        self.now = time.time()

    def run_tool(self, *extra, config=None):
        args = [sys.executable, str(TOOL),
                "--root", str(self.tree),
                "--config", str(config or POLICY),
                "--index", str(self.idx),
                "--lock", str(self.lock),
                "--state", str(self.state),
                "--now", str(self.now),
                "--disk-free-gib", "8.0"] + list(extra)
        env = dict(os.environ)
        env["TMPDIR"] = str(self.tmp)
        env.pop("BRIDGE_DISK_RETENTION_DISABLED", None)
        proc = subprocess.run(args, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, env=env)
        events = []
        for line in proc.stdout.splitlines():
            line = line.strip()
            if line:
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
        return proc, events

    @staticmethod
    def candidates(events):
        return [e for e in events if e.get("event") == "item"
                and e.get("data_class") == "session-git"
                and e.get("action") == "reclaim-session-git"]

    @staticmethod
    def summary(events):
        found = [e for e in events if e.get("event") == "summary"]
        return found[-1] if found else {}

    def build_main_session(self):
        """10 source-gone refs, shared objects, orphans, newer latest."""
        fx = V3Fixture(self.gitroot, "sid-v3", "t-v3")
        old_at = self.now - 10 * 86400
        # refs 0,1 share object A; 2..7 own objects; 8,9(newest) share X,
        # and the root latest also points at X with a newer at.
        markers = ["A", "A", "B", "C", "D", "E", "F", "G", "X", "X"]
        refs, objs = [], {}
        for i, marker in enumerate(markers):
            ref, opath = fx.write_object(source_gone_payload(marker))
            objs[marker] = opath
            age_path(opath, 10)
            refs.append(fx.write_ref("snapshot-%020d.json" % i, ref,
                                     old_at + i, 10 - i * 0.1))
        latest_ref, _ = fx.write_object(source_gone_payload("X"))
        latest = fx.write_ref("", latest_ref, self.now - 86400, 1,
                              latest=True)
        # Orphan objects: one clean source-gone, one dirty (must be kept).
        _, orphan = fx.write_object(source_gone_payload("ORPHAN"))
        age_path(orphan, 10)
        _, orphan_dirty = fx.write_object(
            source_gone_payload("ORPHANDIRTY", dirty=True))
        age_path(orphan_dirty, 10)
        return fx, refs, objs, latest, orphan, orphan_dirty

    def build_active_session(self):
        fx = V3Fixture(self.gitroot, "sid-active", "t-active")
        refs, objs = [], []
        for i in range(3):
            ref, opath = fx.write_object(source_gone_payload("ACT%d" % i))
            objs.append(opath)
            refs.append(fx.write_ref("snapshot-%020d.json" % i, ref,
                                     self.now, 0))
        latest = fx.write_ref("", ref, self.now, 0, latest=True)
        return fx, refs, objs, latest

    def test_v3_refs_objects_orphans_reclaimed_latest_kept(self):
        fx, refs, objs, latest, orphan, orphan_dirty = \
            self.build_main_session()
        afx, arefs, aobjs, alatest = self.build_active_session()

        proc, events = self.run_tool()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        cand_paths = {e["path"] for e in self.candidates(events)}
        # source-gone keep=1: refs 0..8 reclaimable, newest ref 9 kept.
        expected = {str(p) for p in refs[:9]}
        # objects A..G lose their last ref; X is still referenced by the
        # newest ref and by latest, so it must survive.
        expected |= {str(objs[m]) for m in "ABCDEFG"}
        expected.add(str(orphan))
        self.assertEqual(cand_paths, expected,
                         "v3 candidates mismatch; skips=%s" % [
                             (e["path"], e.get("reason")) for e in events
                             if e.get("event") == "item"
                             and e.get("action") == "skip"
                             and "sid-v3" in e.get("path", "")])
        self.assertNotIn(str(latest), cand_paths)
        self.assertNotIn(str(objs["X"]), cand_paths)
        self.assertNotIn(str(orphan_dirty), cand_paths)
        self.assertFalse(any(str(afx.dir) in p or p == str(alatest)
                             for p in cand_paths),
                         "active session must have zero candidates")
        predicted = self.summary(events)["reclaimed_bytes"]
        self.assertEqual(predicted,
                         sum(Path(p).stat().st_size for p in expected))
        # dry-run mutates nothing
        self.assertTrue(all(p.exists() for p in refs + [latest, orphan]))

        proc, events = self.run_tool("--apply", "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.summary(events)["reclaimed_bytes"], predicted)
        for p in refs[:9]:
            self.assertFalse(p.exists(), p)
        for m in "ABCDEFG":
            self.assertFalse(objs[m].exists(), objs[m])
        self.assertFalse(orphan.exists())
        # kept: newest ref, latest, their shared object, dirty orphan,
        # and the whole active session.
        self.assertTrue(refs[9].exists())
        self.assertTrue(latest.exists())
        self.assertTrue(objs["X"].exists())
        self.assertTrue(orphan_dirty.exists())
        self.assertTrue(all(p.exists() for p in arefs + aobjs + [alatest]))

        # second apply is idempotent
        proc, events = self.run_tool("--apply", "--apply-ack", APPLY_ACK)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.summary(events)["reclaimed_bytes"], 0)
        self.assertTrue(objs["X"].exists() and latest.exists())

    def test_v3_object_bytes_count_in_history_budget(self):
        # Clean pushed/merged repo so the byte-budget branch (not
        # source-gone) decides how much history is protected.
        repo = self.tree / "repo"
        repo.mkdir(parents=True)
        env = dict(os.environ)
        env.update({"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x.invalid",
                    "GIT_COMMITTER_NAME": "t",
                    "GIT_COMMITTER_EMAIL": "t@x.invalid"})

        def git(*args):
            return subprocess.run(["git", "-C", str(repo)] + list(args),
                                  check=True, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, env=env, text=True)
        git("init", "-b", "main")
        (repo / "f.txt").write_text("base\n")
        git("add", "f.txt")
        git("commit", "-m", "base")
        head = git("rev-parse", "HEAD").stdout.strip()

        fx = V3Fixture(self.gitroot, "sid-budget", "t-budget")
        old_at = self.now - 2 * 86400
        refs, objs = [], []
        for i in range(6):
            # Incompressible-ish pad so stored object bytes dominate the
            # tiny ref files; budget must count them to bite at all.
            pad = hashlib.sha256(("pad-%d" % i).encode()).hexdigest() * 200
            payload = {"version": 2, "at": 0, "dirty": False, "diff": pad,
                       "repos": [{"path": str(repo), "head": head,
                                  "branch": "main", "dirty": False}]}
            ref, opath = fx.write_object(payload)
            age_path(opath, 2)
            objs.append(opath)
            refs.append(fx.write_ref("snapshot-%020d.json" % i, ref,
                                     old_at + i, 2 - i * 0.1))
        # Budget fits exactly the newest 2 ref+object pairs.
        budget = sum(refs[i].stat().st_size + objs[i].stat().st_size
                     for i in (4, 5))
        policy = json.loads(POLICY.read_text())
        policy["session_git"]["keep_per_session"] = 100
        policy["session_git"]["history_max_bytes"] = budget
        cfg = self.tmp / "policy.json"
        cfg.write_text(json.dumps(policy))

        proc, events = self.run_tool(config=cfg)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        cand_paths = {e["path"] for e in self.candidates(events)}
        expected = {str(p) for p in refs[:4]} | {str(p) for p in objs[:4]}
        self.assertEqual(cand_paths, expected)

    def test_object_only_orphan_and_corrupt_ref_pinning(self):
        # Dir with only objects/ (refs already gone): settled clean
        # orphan is reclaimable on its own classification.
        fx = V3Fixture(self.gitroot, "sid-objonly", "t-objonly")
        _, orphan = fx.write_object(source_gone_payload("OBJONLY"))
        age_path(orphan, 10)
        # Dir with a corrupt history ref: which object it named is
        # unprovable, so even a settled orphan object stays pinned.
        fx2 = V3Fixture(self.gitroot, "sid-corrupt", "t-corrupt")
        _, pinned = fx2.write_object(source_gone_payload("PINNED"))
        age_path(pinned, 10)
        bad = fx2.dir / ("snapshot-%020d.json" % 0)
        bad.write_text('{"v":3,"enc":"zstd","ref":"not-hex"')
        age_path(bad, 10)

        proc, events = self.run_tool()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        cand_paths = {e["path"] for e in self.candidates(events)}
        self.assertIn(str(orphan), cand_paths)
        self.assertNotIn(str(pinned), cand_paths)
        self.assertNotIn(str(bad), cand_paths)


def load_tool():
    spec = importlib.util.spec_from_file_location("disk_retention", TOOL)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(have_zstd(), "needs zstandard module or zstd CLI")
class DiskRetentionV3SafetyTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="disk-retention-v3-")
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.gitroot = self.tmp / "session-git"
        self.gitroot.mkdir(parents=True)
        self.now = time.time()
        self.mod = load_tool()

    def test_apply_revalidates_object_refcount(self):
        fx = V3Fixture(self.gitroot, "sid-rc", "t-rc")
        ref, opath = fx.write_object(source_gone_payload("RC"))
        refpath = fx.write_ref("snapshot-%020d.json" % 0, ref,
                               self.now - 10 * 86400, 10)
        item = {"path": str(opath),
                "meta": {"st": os.lstat(opath), "v3_object_ref": ref,
                         "session_dir": str(fx.dir)}}
        ok, actual, detail = self.mod._apply_delete_session_git(item)
        self.assertFalse(ok)
        self.assertEqual(detail, "v3-object-still-referenced")
        self.assertTrue(opath.exists())
        refpath.unlink()
        ok, actual, detail = self.mod._apply_delete_session_git(item)
        self.assertTrue(ok, detail)
        self.assertGreater(actual, 0)
        self.assertFalse(opath.exists())

    def test_missing_object_is_uncertain_never_candidate(self):
        fx = V3Fixture(self.gitroot, "sid-missing", "t-missing")
        ref, opath = fx.write_object(source_gone_payload("MISS"))
        refpath = fx.write_ref("snapshot-%020d.json" % 0, ref,
                               self.now - 10 * 86400, 10)
        opath.unlink()
        doc, why = self.mod._read_session_git_doc(str(refpath))
        self.assertIsNone(doc)
        self.assertEqual(why, "uncertain-v3-object-missing")
        # hash mismatch is likewise uncertain
        ref2, opath2 = fx.write_object(source_gone_payload("MISS2"))
        opath2.write_bytes(zstd_compress(b'{"dirty":false}'))
        doc, why = self.mod._read_v3_object_doc(str(opath2), ref2)
        self.assertIsNone(doc)
        self.assertEqual(why, "uncertain-v3-object-hash-mismatch")


if __name__ == "__main__":
    unittest.main()
