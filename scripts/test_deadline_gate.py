#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "deadline_gate.py")

def entry(name="spawn", **kw):
    e = {"name": name, "owner": "bridge", "timeout_ms": 5000,
         "propagate": True, "min_remaining_ms": 100}
    e.update(kw)
    return e

def call(call_id="C1", **kw):
    c = {"operation": "spawn", "call_id": call_id,
         "started_ms": 1000, "deadline_ms": 6000,
         "finished_ms": 3000, "status": "success"}
    c.update(kw)
    return c

def clean():
    # parent C1 deadline 6000; child C2 inherits a tighter deadline
    return [call("C1"),
            call("C2", parent_id="C1", started_ms=1500,
                 deadline_ms=5500, finished_ms=2500)]

class DeadlineGate(unittest.TestCase):
    def gate(self, entries, calls, *extra):
        with tempfile.TemporaryDirectory() as d:
            rp, op = os.path.join(d, "r.json"), os.path.join(d, "o.json")
            json.dump({"entries": entries}, open(rp, "w"))
            json.dump({"calls": calls}, open(op, "w"))
            p = subprocess.run([sys.executable, GATE, "--registry", rp,
                                "--observations", op, "--json", *extra],
                               capture_output=True, text=True)
            return p.returncode, json.loads(p.stdout)

    def kinds(self, out):
        return {v["kind"] for v in out["violations"]}

    def test_propagated_tighter_deadline_passes(self):
        rc, out = self.gate([entry()], clean(), "--enforce")
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))

    def test_missing_deadline_when_propagate_required(self):
        c = clean()
        del c[1]["deadline_ms"]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("missing_deadline", self.kinds(out))
        # propagate=False explicitly opts out of the requirement
        rc, out = self.gate([entry(propagate=False)], c, "--enforce")
        self.assertNotIn("missing_deadline", self.kinds(out))

    def test_child_deadline_exceeds_parent(self):
        c = clean()
        c[1]["deadline_ms"] = 9000
        c[1]["finished_ms"] = 2500
        rc, out = self.gate([entry(timeout_ms=20000)], c, "--enforce")
        self.assertIn("deadline_exceeds_parent", self.kinds(out))

    def test_deadline_exceeds_registered_budget(self):
        c = [call(deadline_ms=20000, finished_ms=3000)]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("deadline_exceeds_budget", self.kinds(out))

    def test_unbounded_without_reason(self):
        rc, out = self.gate([entry(timeout_ms=0)], clean(), "--enforce")
        self.assertIn("unbounded_without_reason", self.kinds(out))
        e = entry(timeout_ms=0, unlimited_reason="resident watcher")
        rc, out = self.gate([e], clean(), "--enforce")
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))

    def test_expired_at_start_and_insufficient_slack(self):
        c = [call(started_ms=6000, finished_ms=6100)]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("expired_at_start", self.kinds(out))
        c = [call(started_ms=5950, finished_ms=5990)]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("insufficient_slack", self.kinds(out))

    def test_late_success_and_timeout_not_enforced(self):
        c = [call(finished_ms=7000)]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("late_success", self.kinds(out))
        # same overrun reported as timeout is enforcement working
        c = [call(finished_ms=6100, status="timeout")]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertNotIn("late_success", self.kinds(out))
        self.assertNotIn("timeout_not_enforced", self.kinds(out))
        # no deadline, ran past budget, still success: nothing fired
        c = [call(finished_ms=9000)]
        del c[0]["deadline_ms"]
        rc, out = self.gate([entry(propagate=False)], c, "--enforce")
        self.assertIn("timeout_not_enforced", self.kinds(out))

    def test_orphan_parent_and_cycle(self):
        c = [call(parent_id="NOPE")]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("orphan_parent", self.kinds(out))
        c = [call("C1", parent_id="C2"),
             call("C2", parent_id="C1", started_ms=1500,
                  deadline_ms=5500, finished_ms=2500)]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("parent_cycle", self.kinds(out))

    def test_shadow_never_blocks_and_unregistered(self):
        rc, out = self.gate([], clean())
        self.assertEqual((rc, out["verdict"]), (0, "FAIL"))
        self.assertIn("unregistered_operation", self.kinds(out))

    def test_unknown_status_never_pass(self):
        rc, out = self.gate([entry()], [call(status="???")], "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("unknown_status", self.kinds(out))

    def test_negative_duration_ghost_and_missing_fields(self):
        c = [call(finished_ms=500)]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("negative_duration", self.kinds(out))
        rc, out = self.gate([entry("ghost"), entry()], clean(), "--enforce")
        self.assertIn("ghost_entry", self.kinds(out))
        e = entry()
        del e["owner"]
        rc, out = self.gate([e], clean(), "--enforce")
        self.assertIn("missing_fields", self.kinds(out))
        c = clean() + [call("C1", parent_id="C1")]
        rc, out = self.gate([entry()], c, "--enforce")
        self.assertIn("duplicate_call", self.kinds(out))

    def test_bad_input_unknown(self):
        p = subprocess.run([sys.executable, GATE, "--registry", "/nonexistent",
                            "--observations", "/nonexistent", "--json"],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 2)
        self.assertEqual(json.loads(p.stdout)["verdict"], "UNKNOWN")
        rc, out = self.gate([], [], "--enforce")
        self.assertEqual((rc, out["verdict"]), (2, "UNKNOWN"))

if __name__ == "__main__":
    unittest.main()
