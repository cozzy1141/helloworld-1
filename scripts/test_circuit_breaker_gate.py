#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "circuit_breaker_gate.py")

def run(entries, events, enforce=False):
    with tempfile.TemporaryDirectory() as d:
        rp, op = os.path.join(d, "r.json"), os.path.join(d, "o.json")
        json.dump({"entries": entries}, open(rp, "w"))
        json.dump({"events": events}, open(op, "w"))
        cmd = [sys.executable, GATE, "--registry", rp, "--observations", op]
        if enforce:
            cmd.append("--enforce")
        p = subprocess.run(cmd, capture_output=True, text=True)
        return p.returncode, json.loads(p.stdout)

REG = [{"name": "spawn", "owner": "bridge", "failure_threshold": 3,
        "cooldown_ms": 1000, "fallback": "park", "fallback_required": True}]
def ev(kind, ts, **kw):
    return {"breaker": "spawn", "kind": kind, "ts_ms": ts, **kw}
def kinds(out):
    return sorted(v["kind"] for v in out["violations"])

class Gate(unittest.TestCase):
    def test_healthy_open_reject_fallback_probe_close(self):
        rc, out = run(REG, [ev("failure", 0), ev("failure", 10),
                            ev("failure", 20),
                            ev("rejected", 30, fallback_used=True),
                            ev("success", 1020)], enforce=True)
        self.assertEqual((rc, out["violations"]), (0, []))

    def test_success_resets_consecutive_failures(self):
        rc, out = run(REG, [ev("failure", 0), ev("failure", 10),
                            ev("success", 20), ev("failure", 30),
                            ev("failure", 40), ev("success", 50)],
                      enforce=True)
        self.assertEqual((rc, out["violations"]), (0, []))

    def test_admitted_while_open(self):
        rc, out = run(REG, [ev("failure", 0), ev("failure", 10),
                            ev("failure", 20), ev("failure", 30)])
        self.assertEqual(rc, 0)  # shadow
        self.assertIn("admitted_while_open", kinds(out))
        rc2, _ = run(REG, [ev("failure", 0), ev("failure", 10),
                           ev("failure", 20), ev("failure", 30)],
                     enforce=True)
        self.assertEqual(rc2, 1)

    def test_probe_failure_reopens_with_fresh_cooldown(self):
        rc, out = run(REG, [ev("failure", 0), ev("failure", 10),
                            ev("failure", 20), ev("failure", 1020),
                            ev("success", 1030)])
        self.assertIn("admitted_while_open", kinds(out))

    def test_stuck_open_never_probed(self):
        rc, out = run(REG, [ev("failure", 0), ev("failure", 10),
                            ev("failure", 20),
                            ev("rejected", 5000, fallback_used=True)])
        self.assertIn("stuck_open", kinds(out))

    def test_rejected_while_closed(self):
        rc, out = run(REG, [ev("rejected", 0, fallback_used=True)])
        self.assertIn("rejected_while_closed", kinds(out))

    def test_fallback_missing_in_registry(self):
        reg = [{"name": "spawn", "owner": "bridge", "failure_threshold": 3,
                "cooldown_ms": 1000, "fallback_required": True}]
        rc, out = run(reg, [ev("success", 0)])
        self.assertIn("fallback_missing", kinds(out))

    def test_fallback_not_used_on_reject(self):
        rc, out = run(REG, [ev("failure", 0), ev("failure", 10),
                            ev("failure", 20), ev("rejected", 30)])
        self.assertIn("fallback_not_used", kinds(out))

    def test_unregistered_and_unknown_kind(self):
        rc, out = run(REG, [{"breaker": "other", "kind": "success",
                             "ts_ms": 0}, ev("weird", 10)])
        self.assertIn("unregistered_breaker", kinds(out))
        self.assertIn("unknown_kind", kinds(out))

    def test_ghost_duplicate_missing_fields(self):
        reg = REG + REG + [{"name": "bad", "owner": "x",
                            "failure_threshold": 0, "cooldown_ms": 0}]
        rc, out = run(reg, [ev("success", 0)])
        self.assertIn("duplicate", kinds(out))
        self.assertIn("missing_fields", kinds(out))

    def test_ghost_entry(self):
        reg = REG + [{"name": "idle", "owner": "bridge",
                      "failure_threshold": 2, "cooldown_ms": 500}]
        rc, out = run(reg, [ev("success", 0)])
        self.assertIn("ghost_entry", kinds(out))

    def test_timestamp_regression_and_empty_unknown(self):
        rc, out = run(REG, [ev("success", 100), ev("success", 50)])
        self.assertIn("timestamp_regression", kinds(out))
        rc2, out2 = run(REG, [])
        self.assertEqual(rc2, 2)
        self.assertEqual(out2["verdict"], "UNKNOWN")

if __name__ == "__main__":
    unittest.main()
