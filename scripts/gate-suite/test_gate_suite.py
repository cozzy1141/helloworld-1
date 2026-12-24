#!/usr/bin/env python3
import json
import tempfile
import unittest
from pathlib import Path

from gate_suite import run_suite

FAKE = {
    "pass_gate.py": "import sys,json; json.load(sys.stdin); print('{\"verdict\":\"PASS\"}'); sys.exit(0)\n",
    "fail_gate.py": "import sys,json; json.load(sys.stdin); print('{\"verdict\":\"FAIL\"}'); sys.exit(1)\n",
    "warn_gate.py": "import sys; print('{}'); sys.exit(2)\n",
    "crash_gate.py": "raise RuntimeError('boom')\n",
    "argv_gate.py": "import sys,json; json.load(open(sys.argv[1])); print('{}'); sys.exit(0)\n",
    "hang_gate.py": "import time; time.sleep(30)\n",
}


class GateSuiteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.gates = root / "gates"; self.gates.mkdir()
        self.ev = root / "evidence"; self.ev.mkdir()
        for name, src in FAKE.items():
            (self.gates / name).write_text(src)

    def tearDown(self):
        self.tmp.cleanup()

    def reg(self, name, mode="stdin"):
        return {"name": name, "module": str(self.gates / f"{name}_gate.py"),
                "mode": mode, "evidence": f"{name}.json"}

    def feed(self, name, payload=None):
        (self.ev / f"{name}.json").write_text(json.dumps(payload or {}))

    def test_all_pass_rc0(self):
        self.feed("pass"); self.feed("argv")
        out, rc = run_suite([self.reg("pass"), self.reg("argv", "argv_file")], self.ev)
        self.assertEqual(rc, 0)
        self.assertEqual([g["verdict"] for g in out["gates"]], ["PASS", "PASS"])

    def test_fail_dominates(self):
        self.feed("pass"); self.feed("fail")
        out, rc = run_suite([self.reg("pass"), self.reg("fail")], self.ev)
        self.assertEqual(rc, 1)

    def test_missing_evidence_unknown(self):
        self.feed("pass")
        out, rc = run_suite([self.reg("pass"), self.reg("fail")], self.ev)
        self.assertEqual(rc, 3)
        self.assertEqual(out["gates"][1]["verdict"], "NO_EVIDENCE")

    def test_warn_rc2(self):
        self.feed("warn")
        _, rc = run_suite([self.reg("warn")], self.ev)
        self.assertEqual(rc, 2)

    def test_unknown_beats_warn(self):
        self.feed("warn")
        _, rc = run_suite([self.reg("warn"), self.reg("pass")], self.ev)
        self.assertEqual(rc, 3)

    def test_crash_isolated_unknown(self):
        self.feed("crash"); self.feed("pass")
        out, rc = run_suite([self.reg("crash"), self.reg("pass")], self.ev)
        self.assertEqual(rc, 3)
        self.assertEqual(out["gates"][0]["verdict"], "UNKNOWN")
        self.assertEqual(out["gates"][1]["verdict"], "PASS")

    def test_no_cli_library_unknown(self):
        out, rc = run_suite([{"name": "parked", "module": "x.py", "mode": "none",
                               "evidence": "parked.json"}], self.ev)
        self.assertEqual(rc, 3)
        self.assertEqual(out["gates"][0]["verdict"], "NO_CLI")

    def test_timeout_unknown(self):
        self.feed("hang")
        out, rc = run_suite([self.reg("hang")], self.ev, timeout=1)
        self.assertEqual(rc, 3)
        self.assertEqual(out["gates"][0]["verdict"], "UNKNOWN")


if __name__ == "__main__":
    unittest.main()
