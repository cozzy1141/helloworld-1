#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "flaky_gate.py")
TODAY = "2026-12-25"

def entry(name="TestA", **kw):
    e = {"name": name, "owner": "bridge", "issue": "PLAN-1",
         "quarantined_since": "2026-12-20", "expires": "2027-01-10"}
    e.update(kw)
    return e

def run(name="TestA", results=None):
    return {"name": name, "results": results or ["pass", "fail"] * 6}

class FlakyGate(unittest.TestCase):
    def gate(self, entries, runs, *extra):
        with tempfile.TemporaryDirectory() as d:
            rp, hp = os.path.join(d, "r.json"), os.path.join(d, "h.json")
            json.dump({"entries": entries}, open(rp, "w"))
            json.dump({"runs": runs}, open(hp, "w"))
            p = subprocess.run([sys.executable, GATE, "--registry", rp,
                                "--history", hp, "--today", TODAY, "--json",
                                *extra], capture_output=True, text=True)
            return p.returncode, json.loads(p.stdout)

    def kinds(self, out):
        return {v["kind"] for v in out["violations"]}

    def test_registered_flaky_within_budget_passes(self):
        rc, out = self.gate([entry(max_flip_rate_pct=100)], [run()],
                            "--enforce")
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))

    def test_unregistered_flaky_red(self):
        rc, out = self.gate([], [run()], "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("unregistered_flaky", self.kinds(out))

    def test_shadow_never_blocks(self):
        rc, out = self.gate([], [run()])
        self.assertEqual((rc, out["verdict"]), (0, "FAIL"))

    def test_expired_quarantine(self):
        rc, out = self.gate([entry(expires="2026-12-01",
                                   max_flip_rate_pct=100)], [run()],
                            "--enforce")
        self.assertIn("expired_quarantine", self.kinds(out))

    def test_quarantine_too_long(self):
        rc, out = self.gate([entry(quarantined_since="2026-10-01",
                                   expires="2027-06-01",
                                   max_flip_rate_pct=100)], [run()],
                            "--enforce")
        self.assertIn("quarantine_too_long", self.kinds(out))

    def test_flip_rate_over_budget(self):
        rc, out = self.gate([entry(max_flip_rate_pct=10)], [run()],
                            "--enforce")
        self.assertIn("flip_rate_over", self.kinds(out))

    def test_ghost_and_stable_quarantine(self):
        rc, out = self.gate([entry("Ghost"), entry()],
                            [run(results=["pass"] * 12)], "--enforce")
        self.assertIn("ghost_entry", self.kinds(out))
        self.assertIn("stable_quarantine", self.kinds(out))

    def test_always_failing_is_broken_not_flaky(self):
        rc, out = self.gate([entry(max_flip_rate_pct=100)],
                            [run(results=["fail"] * 12)], "--enforce")
        self.assertIn("always_failing", self.kinds(out))

    def test_unknown_result_never_pass(self):
        rc, out = self.gate([entry(max_flip_rate_pct=100)],
                            [run(results=["pass", "???"] * 6)], "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("unknown_result", self.kinds(out))

    def test_insufficient_history_for_quarantine(self):
        rc, out = self.gate([entry(max_flip_rate_pct=100)],
                            [run(results=["pass", "fail", "pass"])],
                            "--enforce")
        self.assertIn("insufficient_history", self.kinds(out))

    def test_missing_owner_issue_and_bad_input_unknown(self):
        e = entry(max_flip_rate_pct=100)
        del e["owner"], e["issue"]
        rc, out = self.gate([e], [run()], "--enforce")
        self.assertIn("missing_fields", self.kinds(out))
        p = subprocess.run([sys.executable, GATE, "--registry", "/nonexistent",
                            "--history", "/nonexistent", "--json"],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 2)
        self.assertEqual(json.loads(p.stdout)["verdict"], "UNKNOWN")
        rc, out = self.gate([], [], "--enforce")
        self.assertEqual((rc, out["verdict"]), (2, "UNKNOWN"))

if __name__ == "__main__":
    unittest.main()
