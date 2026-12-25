#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "rate_limit_gate.py")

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

# 10/s refill, burst 2, queue up to 1, max queue wait 500ms,
# rejections must carry retry_after.
REG = [{"name": "spawn", "owner": "bridge", "rate_per_sec": 10,
        "burst": 2, "queue_max": 1, "max_wait_ms": 500,
        "retry_after_required": True}]
def ev(kind, ts, **kw):
    return {"limiter": "spawn", "kind": kind, "ts_ms": ts, **kw}
def kinds(out):
    return sorted(v["kind"] for v in out["violations"])

class Gate(unittest.TestCase):
    def test_healthy_burst_queue_reject_refill(self):
        # burst 2 admitted, third queued, fourth rejected w/ retry_after,
        # after 100ms one token refilled, queued dequeued (wait 100ms).
        rc, out = run(REG, [ev("admitted", 0), ev("admitted", 0),
                            ev("queued", 0),
                            ev("rejected", 0, retry_after_ms=100),
                            ev("dequeued", 100, wait_ms=100)],
                      enforce=True)
        self.assertEqual((rc, out["violations"]), (0, []))

    def test_refill_caps_at_burst(self):
        # long idle does not bank more than burst: 3rd instant admit is over.
        rc, out = run(REG, [ev("admitted", 0), ev("admitted", 100000),
                            ev("admitted", 100000), ev("admitted", 100000)])
        self.assertIn("over_admission", kinds(out))

    def test_over_admission_shadow_and_enforce(self):
        evs = [ev("admitted", 0)] * 3
        rc, out = run(REG, evs)
        self.assertEqual(rc, 0)  # shadow
        self.assertIn("over_admission", kinds(out))
        rc2, _ = run(REG, evs, enforce=True)
        self.assertEqual(rc2, 1)

    def test_unjustified_reject_with_tokens_available(self):
        rc, out = run(REG, [ev("rejected", 0, retry_after_ms=100)])
        self.assertIn("unjustified_reject", kinds(out))

    def test_missing_retry_after(self):
        rc, out = run(REG, [ev("admitted", 0), ev("admitted", 0),
                            ev("queued", 0), ev("rejected", 0)])
        self.assertIn("missing_retry_after", kinds(out))
        self.assertNotIn("unjustified_reject", kinds(out))

    def test_queue_overflow_unbounded_backpressure(self):
        rc, out = run(REG, [ev("admitted", 0), ev("admitted", 0),
                            ev("queued", 0), ev("queued", 0)])
        self.assertIn("queue_overflow", kinds(out))

    def test_queue_underflow_and_wait_exceeded(self):
        rc, out = run(REG, [ev("dequeued", 0, wait_ms=10)])
        self.assertIn("queue_underflow", kinds(out))
        rc, out = run(REG, [ev("admitted", 0), ev("admitted", 0),
                            ev("queued", 0),
                            ev("dequeued", 1000, wait_ms=1000)])
        self.assertIn("queue_wait_exceeded", kinds(out))

    def test_cost_exceeds_burst_never_admissible(self):
        rc, out = run(REG, [ev("admitted", 0, cost=5)])
        self.assertIn("cost_exceeds_burst", kinds(out))

    def test_unregistered_and_unknown_kind(self):
        rc, out = run(REG, [{"limiter": "other", "kind": "admitted",
                             "ts_ms": 0}, ev("weird", 10)])
        self.assertIn("unregistered_limiter", kinds(out))
        self.assertIn("unknown_kind", kinds(out))

    def test_ghost_duplicate_missing_fields(self):
        reg = REG + REG + [{"name": "bad", "owner": "x",
                            "rate_per_sec": 0, "burst": 0}]
        rc, out = run(reg, [ev("admitted", 0)])
        self.assertIn("duplicate", kinds(out))
        self.assertIn("missing_fields", kinds(out))
        reg2 = REG + [{"name": "idle", "owner": "bridge",
                       "rate_per_sec": 1, "burst": 1}]
        rc, out = run(reg2, [ev("admitted", 0)])
        self.assertIn("ghost_entry", kinds(out))

    def test_timestamp_regression_and_empty_unknown(self):
        rc, out = run(REG, [ev("admitted", 100), ev("admitted", 50)])
        self.assertIn("timestamp_regression", kinds(out))
        rc2, out2 = run(REG, [])
        self.assertEqual(rc2, 2)
        self.assertEqual(out2["verdict"], "UNKNOWN")

if __name__ == "__main__":
    unittest.main()
