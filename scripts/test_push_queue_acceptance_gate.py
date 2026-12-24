#!/usr/bin/env python3
"""Fail-first tests for push_queue_acceptance_gate (U4-14)."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "push_queue_acceptance_gate.py")


def sha(b):
    return hashlib.sha256(b).hexdigest()


def s2_receipt(name, digest):
    return {
        "overall": "PASS_S2", "package": name, "sha256": digest,
        "task": "t", "implementer": "s1", "acceptor": "s1",
        "grade_claim": "C",
        "lifecycle": {"merged": False, "deployed": False, "enabled": False},
        "s7_criteria": "true row after deploy",
        "s7_successor": {"owner": "push session", "deadline": "deploy+30m"},
        "scenarios": [{
            "id": "S1", "given": "g", "when": "w", "then": "t",
            "expectation_source": "fail-first", "confirmed_by": "taskbook",
            "verdict": "PASS",
            "evidence": [
                {"level": "L1", "command": "py test", "rc": 1,
                 "ref": "red.log FAIL"},
                {"level": "L1", "command": "py test", "rc": 0,
                 "ref": "green.log ok"},
                {"level": "L4", "ref": "REPORT.md"},
            ]}],
    }


class GateTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.addCleanup(self.td.cleanup)
        d = self.td.name
        self.pkg = os.path.join(d, "pkg.tgz")
        with open(self.pkg, "wb") as fh:
            fh.write(b"payload")
        self.digest = sha(b"payload")
        # fake acceptance validator: PASS receipts green unless flag set
        self.validator = os.path.join(d, "acceptance_check.py")
        with open(self.validator, "w") as fh:
            fh.write(
                "import re\n"
                "HEALTHY_ONLY=re.compile(r'^(healthy|200)\\b')\n"
                "def check(r, strict=False):\n"
                "    return ['fake-red'] if r.get('fake_red') else []\n")

    def entry(self, name="pkg-a", digest=None, receipt="s2", **kw):
        digest = digest or self.digest
        e = {"包名": name, "tgz": self.pkg, "sha256": digest,
             "文件清单": ["scripts/x.py"], "基线头": "abc1234",
             "回测rc": 0, "冲突面": "无", "验收判据": "c",
             "状态": "queued"}
        if receipt == "s2":
            e["验收回单"] = s2_receipt(name, digest)
        elif receipt == "pass":
            e["验收回单"] = {"overall": "PASS"}
        elif receipt is not None:
            e["验收回单"] = receipt
        e.update(kw)
        return e

    def run_gate(self, entries, *args):
        q = os.path.join(self.td.name, "push-queue.json")
        with open(q, "w", encoding="utf-8") as fh:
            json.dump({"queue": entries}, fh, ensure_ascii=False)
        p = subprocess.run(
            [sys.executable, GATE, q, "--validator", self.validator,
             "--json", *args], capture_output=True, text=True)
        out = json.loads(p.stdout) if p.stdout.strip().startswith("{") else {}
        return p.returncode, out, p.stdout + p.stderr

    def test_green_s2_and_pass_enforce(self):
        rc, out, _ = self.run_gate(
            [self.entry(), self.entry("pkg-b", sha(b"other"), "pass")],
            "--enforce", "--check-file")
        # pkg-b tgz bytes != its sha -> check-file must red it; use s2 only
        self.assertEqual(rc, 1)
        self.assertEqual(out["green"], 1)
        rc, out, _ = self.run_gate([self.entry()], "--enforce",
                                   "--check-file")
        self.assertEqual(rc, 0)
        self.assertEqual((out["active"], out["green"], out["red"]), (1, 1, 0))

    def test_shadow_red_rc0_enforce_rc1(self):
        bad = self.entry(receipt=None)
        rc, out, _ = self.run_gate([bad])
        self.assertEqual(rc, 0)
        self.assertEqual(out["red"], 1)
        rc, out, _ = self.run_gate([bad], "--enforce")
        self.assertEqual(rc, 1)

    def test_borrowed_receipt_not_pinned(self):
        e = self.entry()
        e["验收回单"] = s2_receipt("other-pkg", self.digest)
        rc, out, _ = self.run_gate([e], "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("not pinned", json.dumps(out))

    def test_pass_receipt_validator_red(self):
        e = self.entry(receipt={"overall": "PASS", "fake_red": True})
        rc, out, _ = self.run_gate([e], "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("fake-red", json.dumps(out))

    def test_terminal_states_excluded(self):
        bad = self.entry(receipt=None, 状态="merged_S3")
        rc, out, _ = self.run_gate([self.entry(), bad], "--enforce")
        self.assertEqual(rc, 0)
        self.assertEqual(out["active"], 1)
        rc, out, _ = self.run_gate([self.entry(), bad], "--enforce", "--all")
        self.assertEqual(rc, 1)
        self.assertEqual(out["active"], 2)

    def test_duplicate_active_sha_red(self):
        rc, out, _ = self.run_gate(
            [self.entry(), self.entry("pkg-b")], "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("duplicate", json.dumps(out))

    def test_missing_or_empty_queue_unknown_rc2(self):
        p = subprocess.run([sys.executable, GATE, "/nonexistent/q.json",
                            "--json"], capture_output=True, text=True)
        self.assertEqual(p.returncode, 2)
        self.assertIn("UNKNOWN", p.stdout)
        rc, out, _ = self.run_gate([], "--enforce")
        self.assertEqual(rc, 2)
        self.assertEqual(out["verdict"], "UNKNOWN")

    def test_min_sample_enforce(self):
        rc, out, _ = self.run_gate([self.entry()], "--enforce",
                                   "--min-sample", "20")
        self.assertEqual(rc, 1)
        self.assertFalse(out["sample_ok"])


if __name__ == "__main__":
    unittest.main()
