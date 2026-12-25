#!/usr/bin/env python3
"""Tests for deploy/disk-growth-slo.py (read-only disk growth SLO sampler).

Fail-first: written before the implementation; running against a missing
script must be red. UNKNOWN is never 0: missing sources / missing heartbeat
/ too-short windows yield null values and UNKNOWN verdicts.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "disk-growth-slo.py")


def run(*args):
    return subprocess.run([sys.executable, SCRIPT, *args],
                          capture_output=True, text=True)


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.sg = os.path.join(self.root, "session-git")
        self.tr = os.path.join(self.root, "transcripts")
        self.tel_active = os.path.join(self.root, "telemetry-active")
        self.tel_seg = os.path.join(self.root, "telemetry-segments")
        self.db = os.path.join(self.root, "bridge.db")
        self.docker = os.path.join(self.root, "docker")
        write(os.path.join(self.sg, "a.git", "pack"), b"x" * 1000)
        write(os.path.join(self.tr, "t1.jsonl"), b"y" * 500)
        write(os.path.join(self.tel_active, "cur.log"), b"z" * 100)
        write(os.path.join(self.tel_seg, "seg1.log"), b"z" * 200)
        write(self.db, b"d" * 2000)
        write(self.db + "-wal", b"w" * 300)
        write(self.db + ".bak1", b"b" * 400)
        write(os.path.join(self.root, "bridge.db.bak-20261225"), b"b" * 50)
        write(os.path.join(self.docker, "image.tar"), b"i" * 700)
        # symlink must not be followed (target outside tree, large)
        outside = os.path.join(self.root, "outside.bin")
        write(outside, b"o" * 99999)
        os.symlink(outside, os.path.join(self.sg, "link.bin"))

    def tearDown(self):
        self.tmp.cleanup()

    def snapshot(self, name, epoch, **over):
        out = os.path.join(self.root, name)
        args = ["snapshot", "--out", out, "--now-epoch", str(epoch),
                "--df-path", over.get("df", self.root),
                "--session-git", over.get("sg", self.sg),
                "--transcripts", over.get("tr", self.tr),
                "--executor-telemetry", self.tel_active,
                "--executor-telemetry", self.tel_seg,
                "--bridge-db", over.get("db", self.db),
                "--docker-path", over.get("docker", self.docker)]
        r = run(*args)
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        with open(out) as fh:
            return out, json.load(fh)

    def diff(self, before, after, *extra):
        r = run("diff", before, after, *extra)
        return r, json.loads(r.stdout)


class TestSnapshot(Fixture):
    def test_sources_bytes_files_and_symlink_not_followed(self):
        _, snap = self.snapshot("s1.json", 1_000_000)
        src = snap["sources"]
        # 1000 pack + symlink's own lstat size (< 99999 target)
        self.assertEqual(src["session-git"]["status"], "ok")
        self.assertGreaterEqual(src["session-git"]["bytes"], 1000)
        self.assertLess(src["session-git"]["bytes"], 2000)
        self.assertEqual(src["session-git"]["files"], 2)
        self.assertEqual(src["transcripts"]["bytes"], 500)
        # executor-telemetry = active + segments
        self.assertEqual(src["executor-telemetry"]["bytes"], 300)
        self.assertEqual(src["executor-telemetry"]["files"], 2)
        # bridge.db family: .db + .db-wal + .bak* siblings
        self.assertEqual(src["bridge-db"]["bytes"], 2000 + 300 + 400 + 50)
        self.assertEqual(src["bridge-db"]["files"], 4)
        self.assertEqual(src["docker"]["bytes"], 700)
        self.assertEqual(src["df"]["status"], "ok")
        self.assertGreater(src["df"]["bytes"], 0)
        self.assertIn("free_bytes", src["df"])
        for entry in src.values():
            self.assertIn("sampled_at", entry)

    def test_missing_source_is_unknown_not_zero(self):
        _, snap = self.snapshot("s1.json", 1_000_000,
                                sg=os.path.join(self.root, "nope"),
                                docker=os.path.join(self.root, "nope2"))
        for name in ("session-git", "docker"):
            self.assertEqual(snap["sources"][name]["status"], "unknown")
            self.assertIsNone(snap["sources"][name]["bytes"])
            self.assertIsNone(snap["sources"][name]["files"])

    def test_empty_existing_dir_is_measured_zero(self):
        empty = os.path.join(self.root, "empty")
        os.makedirs(empty)
        _, snap = self.snapshot("s1.json", 1_000_000, sg=empty)
        self.assertEqual(snap["sources"]["session-git"]["status"], "ok")
        self.assertEqual(snap["sources"]["session-git"]["bytes"], 0)

    def test_docker_inventory_file(self):
        inv = os.path.join(self.root, "docker-inventory.json")
        with open(inv, "w") as fh:
            json.dump({"bytes": 12345, "files": 3}, fh)
        out = os.path.join(self.root, "s.json")
        r = run("snapshot", "--out", out, "--now-epoch", "1000000",
                "--docker-inventory", inv)
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(out) as fh:
            snap = json.load(fh)
        self.assertEqual(snap["sources"]["docker"]["bytes"], 12345)
        # sources not configured at all are UNKNOWN, never 0
        self.assertEqual(snap["sources"]["session-git"]["status"], "unknown")
        self.assertIsNone(snap["sources"]["session-git"]["bytes"])


class TestDiff(Fixture):
    def test_delta_growth_and_reclaimed(self):
        before, _ = self.snapshot("s1.json", 1_000_000)
        write(os.path.join(self.sg, "a.git", "pack2"), b"x" * 86400)
        os.remove(os.path.join(self.tr, "t1.jsonl"))
        write(os.path.join(self.tr, "t2.jsonl"), b"y" * 1500)
        after, _ = self.snapshot("s2.json", 1_000_000 + 86400)  # 1 day
        hb = os.path.join(self.root, "heartbeat.json")
        with open(hb, "w") as fh:
            json.dump({"schema": "bridge-disk-retention-heartbeat/v1",
                       "reclaimed_bytes": 10000}, fh)
        r, d = self.diff(before, after, "--heartbeat", hb)
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        self.assertEqual(d["window_seconds"], 86400)
        self.assertEqual(d["sources"]["session-git"]["delta_bytes"], 86400)
        self.assertEqual(
            d["sources"]["session-git"]["growth_bytes_per_day"], 86400)
        self.assertEqual(d["sources"]["transcripts"]["delta_bytes"], 1000)
        self.assertEqual(d["reclaimed_bytes"], 10000)
        # total excludes df (whole-filesystem, would double count)
        total_delta = 86400 + 1000  # telemetry/db/docker unchanged
        self.assertEqual(d["total"]["delta_bytes"], total_delta)
        # 口径: observed delta already net of retention reclaim, so
        # net_growth = delta + reclaimed (pre-reclaim gross growth)
        self.assertEqual(d["total"]["net_growth_bytes"],
                         total_delta + 10000)
        self.assertIn("delta + reclaimed", d["reclaimed_basis"])
        self.assertEqual(d["overall"], "PASS")

    def test_missing_heartbeat_reclaimed_unknown_not_zero(self):
        before, _ = self.snapshot("s1.json", 1_000_000)
        after, _ = self.snapshot("s2.json", 1_000_000 + 3600)
        r, d = self.diff(before, after)
        self.assertIsNone(d["reclaimed_bytes"])
        self.assertIsNone(d["total"]["net_growth_bytes"])
        # delta itself is still measured; reclaimed gap alone is noted,
        # not silently zero-filled
        self.assertEqual(d["total"]["delta_bytes"], 0)

    def test_short_window_unreliable_no_extrapolation(self):
        before, _ = self.snapshot("s1.json", 1_000_000)
        write(os.path.join(self.sg, "big"), b"x" * 5000)
        after, _ = self.snapshot("s2.json", 1_000_000 + 30)  # < 60s
        r, d = self.diff(before, after)
        sg = d["sources"]["session-git"]
        self.assertEqual(sg["delta_bytes"], 5000)
        self.assertIsNone(sg["growth_bytes_per_day"])
        self.assertTrue(sg["unreliable"])
        self.assertEqual(sg["verdict"], "UNKNOWN")
        self.assertEqual(d["overall"], "UNKNOWN")
        self.assertEqual(r.returncode, 2)

    def test_missing_source_diff_unknown(self):
        before, _ = self.snapshot("s1.json", 1_000_000,
                                  sg=os.path.join(self.root, "nope"))
        after, _ = self.snapshot("s2.json", 1_000_000 + 3600)
        r, d = self.diff(before, after)
        self.assertIsNone(d["sources"]["session-git"]["delta_bytes"])
        self.assertEqual(d["sources"]["session-git"]["verdict"], "UNKNOWN")
        self.assertIsNone(d["total"]["delta_bytes"])  # partial != total
        self.assertIn("partial_delta_bytes", d["total"])
        self.assertEqual(d["overall"], "UNKNOWN")

    def test_threshold_fail_and_zero_means_unlimited(self):
        before, _ = self.snapshot("s1.json", 1_000_000)
        write(os.path.join(self.sg, "big"), b"x" * 100000)
        after, _ = self.snapshot("s2.json", 1_000_000 + 86400)
        policy = os.path.join(self.root, "policy.json")
        with open(policy, "w") as fh:
            json.dump({"thresholds": {
                "session-git": {"growth_bytes_per_day": 50000,
                                "source": "test fixture",
                                "review_trigger": "test"},
                "transcripts": {"growth_bytes_per_day": 0,
                                "source": "test fixture",
                                "review_trigger": "test"}}}, fh)
        r, d = self.diff(before, after, "--policy", policy)
        self.assertEqual(d["sources"]["session-git"]["verdict"], "FAIL")
        self.assertEqual(d["sources"]["transcripts"]["verdict"], "PASS")
        self.assertEqual(d["overall"], "FAIL")  # FAIL > UNKNOWN > PASS
        self.assertEqual(r.returncode, 1)
        # registry fields are echoed for audit
        self.assertEqual(
            d["sources"]["session-git"]["threshold"]["source"],
            "test fixture")


class TestReport(Fixture):
    def test_three_column_report_unknown_frames_eth(self):
        before, _ = self.snapshot("s1.json", 1_000_000)
        after, _ = self.snapshot("s2.json", 1_000_000 + 3600)
        r = run("report", before, after)
        self.assertIn("| frames | UNKNOWN |", r.stdout)
        self.assertIn("| eth | UNKNOWN |", r.stdout)
        self.assertIn("增速", r.stdout)
        self.assertIn("session-git", r.stdout)

    def test_report_with_measured_frames_eth(self):
        before, _ = self.snapshot("s1.json", 1_000_000)
        after, _ = self.snapshot("s2.json", 1_000_000 + 3600)
        r = run("report", before, after, "--frames", "42",
                "--frames-at", "2026-12-25T11:50:00+08:00",
                "--eth-mib-min", "0.037",
                "--eth-at", "2026-12-25T11:50:00+08:00")
        self.assertIn("| frames | 42 |", r.stdout)
        self.assertIn("0.037", r.stdout)
        self.assertIn("2026-12-25T11:50:00+08:00", r.stdout)


if __name__ == "__main__":
    unittest.main()
