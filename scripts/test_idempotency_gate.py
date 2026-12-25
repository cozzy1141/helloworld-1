#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "idempotency_gate.py")

def entry(name="spawn", **kw):
    e = {"name": name, "owner": "bridge", "idempotency": "key",
         "max_attempts": 3, "non_retryable_errors": ["validation", "auth"],
         "min_backoff_ms": 100}
    e.update(kw)
    return e

def att(attempt=1, status="success", **kw):
    a = {"operation": "spawn", "logical_id": "L1", "attempt": attempt,
         "idempotency_key": "K1", "status": status,
         "ts_ms": attempt * 1000}
    if status == "success":
        a["effect_id"] = "E1"
    a.update(kw)
    return a

def clean():
    return [att(1, "error", error_class="timeout"), att(2)]

class IdempotencyGate(unittest.TestCase):
    def gate(self, entries, attempts, *extra):
        with tempfile.TemporaryDirectory() as d:
            rp, op = os.path.join(d, "r.json"), os.path.join(d, "o.json")
            json.dump({"entries": entries}, open(rp, "w"))
            json.dump({"attempts": attempts}, open(op, "w"))
            p = subprocess.run([sys.executable, GATE, "--registry", rp,
                                "--observations", op, "--json", *extra],
                               capture_output=True, text=True)
            return p.returncode, json.loads(p.stdout)

    def kinds(self, out):
        return {v["kind"] for v in out["violations"]}

    def test_keyed_retry_within_budget_passes(self):
        rc, out = self.gate([entry()], clean(), "--enforce")
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))

    def test_retry_without_idempotency_registry_red(self):
        rc, out = self.gate([entry(idempotency="none")], clean(),
                            "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("retry_without_idempotency", self.kinds(out))
        self.assertIn("non_idempotent_retried", self.kinds(out))

    def test_shadow_never_blocks(self):
        rc, out = self.gate([], clean())
        self.assertEqual((rc, out["verdict"]), (0, "FAIL"))
        self.assertIn("unregistered_operation", self.kinds(out))

    def test_missing_and_changed_key(self):
        a = clean()
        del a[0]["idempotency_key"]
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("missing_idempotency_key", self.kinds(out))
        a = clean()
        a[1]["idempotency_key"] = "K2"
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("key_changed_across_retries", self.kinds(out))

    def test_duplicate_effect_and_key_reuse(self):
        a = [att(1), att(2, effect_id="E2")]
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("duplicate_effect", self.kinds(out))
        self.assertIn("retry_after_success", self.kinds(out))
        a = clean() + [att(1, logical_id="L2", effect_id="E9")]
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("key_reuse_across_logical", self.kinds(out))

    def test_budget_and_non_retryable(self):
        a = [att(i, "error", error_class="timeout") for i in (1, 2, 3, 4)]
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("retry_budget_exceeded", self.kinds(out))
        a = [att(1, "error", error_class="validation"), att(2)]
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("retry_on_non_retryable", self.kinds(out))

    def test_unknown_outcome_without_key(self):
        e = entry(idempotency="natural")
        a = [att(1, "unknown"), att(2)]
        for x in a:
            del x["idempotency_key"]
        rc, out = self.gate([e], a, "--enforce")
        self.assertNotIn("unknown_outcome_without_key", self.kinds(out))
        e = entry(idempotency="none", max_attempts=1)
        rc, out = self.gate([e], a, "--enforce")
        self.assertIn("unknown_outcome_without_key", self.kinds(out))

    def test_backoff_too_short(self):
        a = clean()
        a[1]["ts_ms"] = a[0]["ts_ms"] + 10
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("backoff_too_short", self.kinds(out))

    def test_sequence_gap_and_duplicate_attempt(self):
        a = [att(1, "error", error_class="timeout"), att(3)]
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("attempt_sequence_gap", self.kinds(out))
        a = [att(1, "error", error_class="timeout"),
             att(1, "error", error_class="timeout"), att(2)]
        rc, out = self.gate([entry()], a, "--enforce")
        self.assertIn("duplicate_attempt", self.kinds(out))

    def test_unknown_status_never_pass(self):
        rc, out = self.gate([entry()], [att(1, "???")], "--enforce")
        self.assertEqual(rc, 1)
        self.assertIn("unknown_status", self.kinds(out))

    def test_ghost_and_missing_fields(self):
        rc, out = self.gate([entry("ghost"), entry()], clean(), "--enforce")
        self.assertIn("ghost_entry", self.kinds(out))
        e = entry()
        del e["owner"]
        rc, out = self.gate([e], clean(), "--enforce")
        self.assertIn("missing_fields", self.kinds(out))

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
