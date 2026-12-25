#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "benchmark_regression_gate.py")

def run(reg, res, enforce=False):
    with tempfile.TemporaryDirectory() as d:
        rp, sp = os.path.join(d, "reg.json"), os.path.join(d, "res.json")
        with open(rp, "w") as f: json.dump(reg, f)
        with open(sp, "w") as f: json.dump(res, f)
        cmd = [sys.executable, GATE, "--registry", rp, "--results", sp, "--json"]
        if enforce: cmd.append("--enforce")
        p = subprocess.run(cmd, capture_output=True, text=True)
        return p.returncode, json.loads(p.stdout)

def reg(**kw):
    e = {"name": "BenchmarkSpawn", "owner": "bridge", "baseline": 1000,
         "tolerance_pct": 10}
    e.update(kw); return {"entries": [e]}

def res(**kw):
    r = {"name": "BenchmarkSpawn", "value": 1050, "samples": 5}
    r.update(kw); return {"results": [r]}

def kinds(out): return [v["kind"] for v in out["violations"]]

class T(unittest.TestCase):
    def test_pass_within_tolerance(self):
        rc, out = run(reg(), res(), enforce=True)
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))

    def test_regression_shadow_rc0_enforce_rc1(self):
        rc, out = run(reg(), res(value=1200))
        self.assertEqual((rc, out["verdict"]), (0, "FAIL"))
        self.assertIn("regression", kinds(out))
        rc, out = run(reg(), res(value=1200), enforce=True)
        self.assertEqual(rc, 1)

    def test_higher_better_regression(self):
        rc, out = run(reg(direction="higher_better"), res(value=800), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("regression", kinds(out))
        rc, out = run(reg(direction="higher_better"), res(value=950), enforce=True)
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))

    def test_over_budget(self):
        rc, out = run(reg(budget=1100), res(value=1150), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("over_budget", kinds(out))

    def test_stale_baseline_ratchet(self):
        # 30% faster than baseline: baseline must be ratcheted, not left loose
        rc, out = run(reg(), res(value=700), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("stale_baseline", kinds(out))

    def test_unknown_value_not_pass(self):
        for bad in (None, 0, -5, "fast"):
            rc, out = run(reg(), res(value=bad), enforce=True)
            self.assertEqual(rc, 1, bad); self.assertIn("unknown_value", kinds(out))

    def test_unregistered_and_missing_result(self):
        rc, out = run(reg(), {"results": [{"name": "BenchmarkOther", "value": 1}]},
                      enforce=True)
        self.assertEqual(rc, 1)
        self.assertIn("unregistered_benchmark", kinds(out))
        self.assertIn("missing_result", kinds(out))

    def test_duplicate_and_missing_fields(self):
        bad = {"entries": [{"name": "B", "owner": "x", "baseline": 10},
                           {"name": "B", "owner": "x", "baseline": 10},
                           {"name": "C", "baseline": 0}]}
        rc, out = run(bad, {"results": [{"name": "B", "value": 10}]}, enforce=True)
        self.assertEqual(rc, 1)
        self.assertIn("duplicate", kinds(out))
        self.assertIn("missing_fields", kinds(out))

    def test_noisy_or_insufficient_samples(self):
        rc, out = run(reg(), res(samples=1), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("insufficient_samples", kinds(out))
        rc, out = run(reg(), res(cv_pct=25), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("noisy_result", kinds(out))

    def test_bad_input_unknown_rc2(self):
        rc, out = run({"entries": []}, res(), enforce=True)
        self.assertEqual((rc, out["verdict"]), (2, "UNKNOWN"))
        rc, out = run(reg(), {"results": []}, enforce=True)
        self.assertEqual((rc, out["verdict"]), (2, "UNKNOWN"))

if __name__ == "__main__":
    unittest.main()
