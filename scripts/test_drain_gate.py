#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "drain_gate.py")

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

# relay must drain within 5s of the shutdown signal, reject new work
# while draining, and drop readiness so the LB stops sending traffic.
REG = [{"name": "relay", "owner": "bridge", "drain_timeout_ms": 5000,
        "reject_new": True, "readiness_drop_required": True}]
def ev(kind, ts, comp="relay"):
    return {"component": comp, "kind": kind, "ts_ms": ts}
def kinds(out):
    return sorted(v["kind"] for v in out["violations"])

class Gate(unittest.TestCase):
    def test_healthy_drain(self):
        rc, out = run(REG, [ev("admitted", 0), ev("admitted", 10),
                            ev("shutdown_signal", 100),
                            ev("readiness_dropped", 110),
                            ev("rejected", 120),
                            ev("completed", 500), ev("completed", 900),
                            ev("exited", 1000)], enforce=True)
        self.assertEqual((rc, out["violations"]), (0, []))

    def test_admitted_during_drain_shadow_and_enforce(self):
        evs = [ev("shutdown_signal", 0), ev("readiness_dropped", 10),
               ev("admitted", 20), ev("completed", 30), ev("exited", 40)]
        rc, out = run(REG, evs)
        self.assertEqual(rc, 0)  # shadow
        self.assertIn("admitted_during_drain", kinds(out))
        rc2, _ = run(REG, evs, enforce=True)
        self.assertEqual(rc2, 1)

    def test_exit_with_inflight_drops_work(self):
        rc, out = run(REG, [ev("admitted", 0), ev("shutdown_signal", 100),
                            ev("readiness_dropped", 110), ev("exited", 200)])
        self.assertIn("exit_with_inflight", kinds(out))

    def test_drain_timeout_exceeded(self):
        rc, out = run(REG, [ev("admitted", 0), ev("shutdown_signal", 100),
                            ev("readiness_dropped", 110),
                            ev("completed", 9000), ev("exited", 9100)])
        self.assertIn("drain_timeout_exceeded", kinds(out))
        self.assertNotIn("exit_with_inflight", kinds(out))

    def test_force_kill_timing(self):
        # killed 1s into a 5s drain budget: never given the chance.
        rc, out = run(REG, [ev("admitted", 0), ev("shutdown_signal", 100),
                            ev("readiness_dropped", 110),
                            ev("force_killed", 1100)])
        self.assertIn("force_kill_before_timeout", kinds(out))
        # killed after the budget with work still stuck: sanctioned.
        rc, out = run(REG, [ev("admitted", 0), ev("shutdown_signal", 100),
                            ev("readiness_dropped", 110),
                            ev("force_killed", 6000)], enforce=True)
        self.assertEqual((rc, out["violations"]), (0, []))

    def test_force_kill_without_signal(self):
        rc, out = run(REG, [ev("admitted", 0), ev("force_killed", 100)])
        self.assertIn("force_kill_without_signal", kinds(out))

    def test_readiness_not_dropped(self):
        rc, out = run(REG, [ev("shutdown_signal", 0), ev("exited", 100)])
        self.assertIn("readiness_not_dropped", kinds(out))

    def test_stuck_draining(self):
        # signal at 0, still rejecting past the 5s budget, never exits.
        rc, out = run(REG, [ev("admitted", 0), ev("shutdown_signal", 0),
                            ev("readiness_dropped", 10),
                            ev("rejected", 9000)])
        self.assertIn("stuck_draining", kinds(out))

    def test_drain_incomplete_unknown_not_pass(self):
        # window ends mid-drain inside budget: UNKNOWN, never PASS.
        rc, out = run(REG, [ev("admitted", 0), ev("shutdown_signal", 100),
                            ev("readiness_dropped", 110),
                            ev("rejected", 200)], enforce=True)
        self.assertEqual(rc, 1)
        self.assertIn("drain_incomplete", kinds(out))

    def test_underflow_and_exit_without_signal(self):
        rc, out = run(REG, [ev("completed", 0), ev("shutdown_signal", 10),
                            ev("readiness_dropped", 20), ev("exited", 30)])
        self.assertIn("inflight_underflow", kinds(out))
        rc, out = run(REG, [ev("admitted", 0), ev("completed", 10),
                            ev("exited", 20)])
        self.assertIn("exit_without_signal", kinds(out))

    def test_after_exit_unregistered_unknown(self):
        rc, out = run(REG, [ev("shutdown_signal", 0),
                            ev("readiness_dropped", 10), ev("exited", 20),
                            ev("admitted", 30),
                            ev("admitted", 40, comp="ghostsvc"),
                            ev("teleported", 50)])
        ks = kinds(out)
        self.assertIn("event_after_exit", ks)
        self.assertIn("unregistered_component", ks)
        self.assertIn("unknown_kind", ks)

    def test_registry_hygiene_and_bad_input(self):
        rc, out = run(REG + [dict(REG[0]),
                             {"name": "broken", "owner": "bridge"}],
                      [ev("admitted", 0), ev("completed", 10)])
        ks = kinds(out)
        self.assertIn("duplicate", ks)
        self.assertIn("missing_fields", ks)
        # registered, never observed
        rc, out = run(REG + [{"name": "idle", "owner": "bridge",
                              "drain_timeout_ms": 1000}],
                      [ev("admitted", 0), ev("completed", 10)])
        self.assertIn("ghost_entry", kinds(out))
        # empty observations: UNKNOWN rc2, no fake green
        rc, out = run(REG, [])
        self.assertEqual((rc, out["verdict"]), (2, "UNKNOWN"))

if __name__ == "__main__":
    unittest.main()
