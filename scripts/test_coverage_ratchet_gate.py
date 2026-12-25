#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "coverage_ratchet_gate.py")

def run(reg, rep, extra=()):
    with tempfile.TemporaryDirectory() as d:
        rp, pp = os.path.join(d, "reg.json"), os.path.join(d, "rep.json")
        if reg is not None:
            open(rp, "w").write(json.dumps(reg))
        if rep is not None:
            open(pp, "w").write(json.dumps(rep))
        r = subprocess.run([sys.executable, GATE, "--registry", rp, "--reports", pp, "--json", *extra],
                           capture_output=True, text=True)
        try:
            out = json.loads(r.stdout)
        except Exception:
            out = {"raw": r.stdout, "err": r.stderr}
        return r.returncode, out

REG = {"entries": [{"package": "internal/a", "owner": "x", "baseline_pct": 80.0},
                   {"package": "internal/b", "owner": "y", "baseline_pct": 58.0, "floor_pct": 60.0}]}
OK = {"reports": [{"package": "internal/a", "coverage_pct": 80.5},
                  {"package": "internal/b", "coverage_pct": 61.0}]}

class T(unittest.TestCase):
    def kinds(self, out):
        return {v["kind"] for v in out.get("violations", [])}
    def test_ok_enforce(self):
        rc, out = run(REG, OK, ["--enforce"]); self.assertEqual(rc, 0, out); self.assertEqual(out["violations"], [])
    def test_regression(self):
        rep = {"reports": [{"package": "internal/a", "coverage_pct": 70.0},
                           {"package": "internal/b", "coverage_pct": 61.0}]}
        rc, out = run(REG, rep); self.assertEqual(rc, 0); self.assertIn("coverage_regression", self.kinds(out))
        rc, out = run(REG, rep, ["--enforce"]); self.assertEqual(rc, 1)
    def test_below_floor(self):
        rep = {"reports": [{"package": "internal/a", "coverage_pct": 80.5},
                           {"package": "internal/b", "coverage_pct": 55.0}]}
        rc, out = run(REG, rep, ["--enforce"]); self.assertEqual(rc, 1); self.assertIn("below_floor", self.kinds(out))
    def test_stale_baseline_must_raise(self):
        rep = {"reports": [{"package": "internal/a", "coverage_pct": 95.0},
                           {"package": "internal/b", "coverage_pct": 61.0}]}
        rc, out = run(REG, rep, ["--enforce"]); self.assertEqual(rc, 1); self.assertIn("stale_baseline", self.kinds(out))
    def test_unregistered_and_ghost(self):
        rep = {"reports": [{"package": "internal/a", "coverage_pct": 80.5},
                           {"package": "internal/c", "coverage_pct": 90.0}]}
        rc, out = run(REG, rep, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("unregistered_package", self.kinds(out)); self.assertIn("ghost_entry", self.kinds(out))
    def test_unknown_coverage_not_pass(self):
        rep = {"reports": [{"package": "internal/a", "coverage_pct": None},
                           {"package": "internal/b", "coverage_pct": 61.0}]}
        rc, out = run(REG, rep, ["--enforce"]); self.assertEqual(rc, 1); self.assertIn("unknown_coverage", self.kinds(out))
    def test_duplicate_and_missing_fields(self):
        reg = {"entries": [{"package": "internal/a", "owner": "x", "baseline_pct": 80.0},
                           {"package": "internal/a", "baseline_pct": 10.0}]}
        rc, out = run(reg, OK, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("duplicate", self.kinds(out)); self.assertIn("missing_fields", self.kinds(out))
    def test_missing_input_rc2(self):
        rc, out = run(None, OK); self.assertEqual(rc, 2); self.assertEqual(out["verdict"], "UNKNOWN")
        rc, out = run(REG, None); self.assertEqual(rc, 2)
    def test_tolerance(self):
        rep = {"reports": [{"package": "internal/a", "coverage_pct": 79.8},
                           {"package": "internal/b", "coverage_pct": 61.0}]}
        rc, out = run(REG, rep, ["--enforce", "--tolerance-pct", "0.5"]); self.assertEqual(rc, 0, out)

if __name__ == "__main__":
    unittest.main()
