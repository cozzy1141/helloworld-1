#!/usr/bin/env python3
import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
CKPT = {"task_id": "t1", "epoch": 0, "branch": "fix/x", "head": "abc", "progress": "step2"}


def run(payload):
    proc = subprocess.run(
        [sys.executable, str(HERE / "parked.py")],
        input=json.dumps(payload) if payload is not None else "",
        capture_output=True, text=True, timeout=10)
    return proc.returncode, json.loads(proc.stdout)


class ParkedCliTest(unittest.TestCase):
    def test_park_resume_full_chain(self):
        rc, out = run({"events": [
            {"action": "start", "task_id": "t1"},
            {"action": "park", "checkpoint": CKPT, "parked_at": 100, "ttl_s": 3600},
            {"action": "resume", "task_id": "t1"},
            {"action": "done", "task_id": "t1"},
        ]})
        self.assertEqual(rc, 0)
        self.assertEqual(out["verdict"], "PASS")
        self.assertEqual(out["states"]["t1"], "done")
        self.assertEqual(out["successors"][0]["epoch"], 1)

    def test_fencing_violation_rc1(self):
        rc, out = run({"events": [
            {"action": "resume_from", "checkpoint": CKPT},
            {"action": "resume_from", "checkpoint": CKPT},
        ]})
        self.assertEqual(rc, 1)
        self.assertEqual(out["verdict"], "FAIL")
        self.assertTrue(any("fencing" in v.lower() or "stale" in v.lower()
                            for v in out["violations"]))

    def test_expire_overdue_no_decision_rc1(self):
        rc, out = run({"events": [
            {"action": "start", "task_id": "t1"},
            {"action": "park", "checkpoint": CKPT, "parked_at": 0, "ttl_s": 10},
            {"action": "expire", "task_id": "t1", "now": 999},
        ]})
        self.assertEqual(rc, 1)
        self.assertEqual(out["verdict"], "FAIL")

    def test_empty_unknown_rc3(self):
        rc, out = run(None)
        self.assertEqual(rc, 3)
        self.assertEqual(out["verdict"], "UNKNOWN")
        rc, out = run({"events": []})
        self.assertEqual(rc, 3)
        self.assertEqual(out["verdict"], "UNKNOWN")

    def test_stdout_json_parseable_on_bad_input(self):
        proc = subprocess.run([sys.executable, str(HERE / "parked.py")],
                              input="not json", capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, 3)
        out = json.loads(proc.stdout)
        self.assertEqual(out["verdict"], "UNKNOWN")


if __name__ == "__main__":
    unittest.main()
