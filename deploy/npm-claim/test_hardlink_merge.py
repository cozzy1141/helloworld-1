#!/usr/bin/env python3
"""Fail-first fixture for hardlink_merge.py (npm-global <-> agents).

Covers: identical big file linked, same-size different content untouched,
.js excluded by default (noresume in-place rewrite risk), dry-run zero
change, manifest contents, rollback restores independent copy,
already-same-inode skipped, below-threshold skipped, mode mismatch
skipped, cross-filesystem refusal helper.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "hardlink_merge.py"
BIG = 300_000  # > test --min-size, deterministic content


def blob(seed: bytes, n: int = BIG) -> bytes:
    return (seed * (n // len(seed) + 1))[:n]


class HardlinkMergeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.a = base / "npm-global"
        self.b = base / "agents"
        (self.a / "pkg").mkdir(parents=True)
        (self.b / "pkg").mkdir(parents=True)
        self.manifest = base / "manifest.json"

    def tearDown(self):
        self.tmp.cleanup()

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            capture_output=True, text=True, timeout=60,
        )

    def merge(self, mode="dry-run", *extra):
        return self.run_cli(mode, "--src", str(self.a), "--dst", str(self.b),
                            "--min-size", "1024",
                            "--manifest", str(self.manifest), *extra)

    def write_pair(self, rel, data_a, data_b=None, mode=0o755):
        pa, pb = self.a / rel, self.b / rel
        pa.parent.mkdir(parents=True, exist_ok=True)
        pb.parent.mkdir(parents=True, exist_ok=True)
        pa.write_bytes(data_a)
        pb.write_bytes(data_a if data_b is None else data_b)
        os.chmod(pa, mode)
        os.chmod(pb, mode)
        return pa, pb

    def test_script_exists(self):
        self.assertTrue(SCRIPT.is_file(), f"missing {SCRIPT}")

    def test_dry_run_zero_change_and_manifest_plan(self):
        pa, pb = self.write_pair("pkg/claude", blob(b"SDK-BINARY-"))
        before = (pa.stat().st_ino, pb.stat().st_ino, pb.stat().st_nlink)
        r = self.merge()  # dry-run subcommand
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        after = (pa.stat().st_ino, pb.stat().st_ino, pb.stat().st_nlink)
        self.assertEqual(before, after, "dry-run must not change inodes/nlink")
        self.assertNotEqual(pa.stat().st_ino, pb.stat().st_ino)
        man = json.loads(self.manifest.read_text())
        self.assertEqual(len(man["entries"]), 1)
        e = man["entries"][0]
        for side in ("canonical", "target"):
            for key in ("path", "inode", "nlink", "sha256", "size"):
                self.assertIn(key, e[side], f"{side}.{key} missing")
        self.assertEqual(e["canonical"]["sha256"], e["target"]["sha256"])
        self.assertIn("dry-run", r.stdout)

    def test_apply_links_identical_big_file(self):
        pa, pb = self.write_pair("pkg/claude", blob(b"SDK-BINARY-"))
        r = self.merge("apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(pa.stat().st_ino, pb.stat().st_ino)
        self.assertEqual(pa.stat().st_nlink, 2)
        self.assertEqual(pb.read_bytes(), blob(b"SDK-BINARY-"))

    def test_same_size_different_content_untouched(self):
        pa, pb = self.write_pair("pkg/claude", blob(b"AAAA"), blob(b"BBBB"))
        r = self.merge("apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotEqual(pa.stat().st_ino, pb.stat().st_ino)
        self.assertEqual(pb.read_bytes(), blob(b"BBBB"))

    def test_js_and_json_excluded_by_default(self):
        pa, pb = self.write_pair("pkg/dist/acp-agent.js", blob(b"JS-"), mode=0o644)
        qa, qb = self.write_pair("pkg/package.json", blob(b"JSON-"), mode=0o644)
        r = self.merge("apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotEqual(pa.stat().st_ino, pb.stat().st_ino, ".js must not be linked")
        self.assertNotEqual(qa.stat().st_ino, qb.stat().st_ino, ".json must not be linked")

    def test_below_threshold_skipped(self):
        pa, pb = self.write_pair("pkg/small.bin", b"x" * 512, mode=0o644)
        r = self.merge("apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotEqual(pa.stat().st_ino, pb.stat().st_ino)

    def test_already_same_inode_skipped(self):
        pa, pb = self.write_pair("pkg/claude", blob(b"SDK-BINARY-"))
        pb.unlink()
        os.link(pa, pb)
        r = self.merge("apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(pa.stat().st_nlink, 2, "no double link")
        self.assertIn("already_same_inode", r.stdout)

    def test_mode_mismatch_skipped(self):
        pa, pb = self.write_pair("pkg/claude", blob(b"SDK-BINARY-"))
        os.chmod(pb, 0o644)
        r = self.merge("apply")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotEqual(pa.stat().st_ino, pb.stat().st_ino)
        self.assertIn("mode_mismatch", r.stdout)

    def test_rollback_restores_independent_copy(self):
        pa, pb = self.write_pair("pkg/claude", blob(b"SDK-BINARY-"))
        self.assertEqual(self.merge("apply").returncode, 0)
        self.assertEqual(pa.stat().st_ino, pb.stat().st_ino)
        # rollback preview first: zero change
        r = self.run_cli("rollback", "--manifest", str(self.manifest), "--preview")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(pa.stat().st_ino, pb.stat().st_ino, "rollback preview changed inode")
        # rollback: independent copy, content+mode restored
        r = self.run_cli("rollback", "--manifest", str(self.manifest))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotEqual(pa.stat().st_ino, pb.stat().st_ino)
        self.assertEqual(pb.read_bytes(), blob(b"SDK-BINARY-"))
        self.assertEqual(pb.stat().st_mode & 0o777, 0o755)
        self.assertEqual(pa.stat().st_nlink, 1)
        # in-place rewrite of the restored copy no longer touches canonical
        with open(pb, "r+b") as f:
            f.write(b"PATCHED!")
        self.assertEqual(pa.read_bytes()[:8], blob(b"SDK-BINARY-")[:8])

    def test_cross_filesystem_refused(self):
        sys.path.insert(0, str(HERE))
        import hardlink_merge
        with self.assertRaises(hardlink_merge.CrossFilesystemError):
            hardlink_merge.ensure_same_filesystem(111, 222)
        hardlink_merge.ensure_same_filesystem(111, 111)  # must not raise


if __name__ == "__main__":
    unittest.main(verbosity=2)
