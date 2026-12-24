#!/usr/bin/env python3
import json, subprocess, sys, tempfile, unittest
from pathlib import Path
HERE = Path(__file__).parent
GATE = HERE / "redundancy_registry_gate.py"
def run(reg, *args):
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "reg.json"
        if reg is not None:
            p.write_text(json.dumps(reg))
        r = subprocess.run([sys.executable, str(GATE), "--registry", str(p), "--json", *args],
                           capture_output=True, text=True)
        out = json.loads(r.stdout) if r.stdout.strip().startswith("{") else {}
        return r.returncode, out
GOOD = {"entries": [
  {"id": "r1", "cluster": "pilot-a", "paths": ["a/x.go", "b/x.go"], "verdict": "true_redundant",
   "evidence": "dupbaseline block 42, same semantics", "owner": "keeper", "expires": "2027-01-31", "action": "merge"},
  {"id": "r2", "cluster": "pilot-a", "paths": ["a/y.go"], "verdict": "false_positive",
   "evidence": "diff error handling", "owner": "keeper", "expires": "2027-01-31", "action": "keep"}]}
class T(unittest.TestCase):
    def test_good_shadow_rc0(self):
        rc, o = run(GOOD); self.assertEqual(rc, 0); self.assertEqual(o["entries"], 2); self.assertEqual(o["violations"], [])
    def test_missing_registry_rc2_unknown(self):
        rc, o = run(None); self.assertEqual(rc, 2); self.assertEqual(o["status"], "UNKNOWN")
    def test_empty_entries_rc2(self):
        rc, o = run({"entries": []}); self.assertEqual(rc, 2)
    def test_no_evidence_shadow_rc0_enforce_rc1(self):
        bad = json.loads(json.dumps(GOOD)); bad["entries"][0]["evidence"] = ""
        rc, o = run(bad); self.assertEqual(rc, 0); self.assertTrue(o["violations"])
        rc, o = run(bad, "--enforce"); self.assertEqual(rc, 1)
    def test_unknown_verdict_enforce_rc1(self):
        bad = json.loads(json.dumps(GOOD)); bad["entries"][0]["verdict"] = "maybe"
        rc, o = run(bad, "--enforce"); self.assertEqual(rc, 1)
    def test_expired_enforce_rc1(self):
        bad = json.loads(json.dumps(GOOD)); bad["entries"][0]["expires"] = "2020-01-01"
        rc, o = run(bad, "--enforce", "--today", "2026-12-25"); self.assertEqual(rc, 1)
        self.assertTrue(any("expired" in v for v in o["violations"]))
    def test_dup_id_enforce_rc1(self):
        bad = json.loads(json.dumps(GOOD)); bad["entries"][1]["id"] = "r1"
        rc, o = run(bad, "--enforce"); self.assertEqual(rc, 1)
    def test_pilot_cluster_min(self):
        rc, o = run(GOOD, "--enforce", "--pilot-cluster", "pilot-a", "--pilot-min", "3")
        self.assertEqual(rc, 1); self.assertEqual(o["pilot_count"], 2)
        rc, o = run(GOOD, "--enforce", "--pilot-cluster", "pilot-a", "--pilot-min", "2")
        self.assertEqual(rc, 0)
if __name__ == "__main__":
    unittest.main()
