#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "structured_log_gate.py")

def run(reg, samples, extra=()):
    with tempfile.TemporaryDirectory() as d:
        rp, sp = os.path.join(d, "reg.json"), os.path.join(d, "samples.json")
        if reg is not None:
            open(rp, "w").write(json.dumps(reg))
        if samples is not None:
            open(sp, "w").write(json.dumps(samples))
        r = subprocess.run([sys.executable, GATE, "--registry", rp, "--samples", sp, "--json", *extra],
                           capture_output=True, text=True)
        try:
            out = json.loads(r.stdout)
        except Exception:
            out = {"raw": r.stdout, "err": r.stderr}
        return r.returncode, out

REG = {"entries": [
    {"component": "relay", "owner": "x", "correlation_field": "trace_id",
     "required_fields": ["ts", "level", "msg", "trace_id"]},
    {"component": "dispatch", "owner": "y", "correlation_field": "session_id",
     "required_fields": ["ts", "level", "msg", "session_id"]}]}
OK = {"samples": [
    {"component": "relay", "fields": {"ts": "2026-12-25T09:48:00Z", "level": "info",
                                       "msg": "frame ok", "trace_id": "t-1"}},
    {"component": "dispatch", "fields": {"ts": "2026-12-25T09:48:01Z", "level": "warn",
                                          "msg": "retry", "session_id": "s-1"}}]}

def one(comp, fields):
    other = OK["samples"][1] if comp == "relay" else OK["samples"][0]
    return {"samples": [{"component": comp, "fields": fields}, other]}

class T(unittest.TestCase):
    def kinds(self, out):
        return {v["kind"] for v in out.get("violations", [])}
    def test_ok_enforce(self):
        rc, out = run(REG, OK, ["--enforce"]); self.assertEqual(rc, 0, out)
        self.assertEqual(out["violations"], []); self.assertEqual(out["verdict"], "PASS")
    def test_missing_correlation_id(self):
        s = one("relay", {"ts": "t", "level": "info", "msg": "x"})
        rc, out = run(REG, s); self.assertEqual(rc, 0)  # shadow
        self.assertIn("missing_correlation_id", self.kinds(out))
        rc, out = run(REG, s, ["--enforce"]); self.assertEqual(rc, 1)
    def test_empty_correlation_id_not_pass(self):
        s = one("dispatch", {"ts": "t", "level": "info", "msg": "x", "session_id": "  "})
        rc, out = run(REG, s, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("missing_correlation_id", self.kinds(out))
    def test_missing_required_field_and_unknown_level(self):
        s = one("relay", {"level": "shouty", "msg": "x", "trace_id": "t-1"})
        rc, out = run(REG, s, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("missing_required_field", self.kinds(out))
        self.assertIn("unknown_level", self.kinds(out))
    def test_unstructured_sample(self):
        s = {"samples": ["relay: frame ok plain text", OK["samples"][1],
                         {"component": "relay", "fields": "not-a-dict"}]}
        rc, out = run(REG, s, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("unstructured_log", self.kinds(out))
    def test_secret_in_log(self):
        s = one("relay", {"ts": "t", "level": "info", "msg": "x", "trace_id": "t-1",
                          "api_token": "abc"})
        rc, out = run(REG, s, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("secret_in_log", self.kinds(out))
    def test_unregistered_and_ghost(self):
        s = {"samples": [OK["samples"][0],
                         {"component": "mystery", "fields": {"ts": "t", "level": "info",
                                                             "msg": "x", "trace_id": "t-9"}}]}
        rc, out = run(REG, s, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("unregistered_component", self.kinds(out))
        self.assertIn("ghost_entry", self.kinds(out))
    def test_duplicate_and_missing_fields(self):
        reg = {"entries": [REG["entries"][0],
                           {"component": "relay", "correlation_field": "trace_id"}]}
        rc, out = run(reg, OK, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("duplicate", self.kinds(out))
        self.assertIn("missing_fields", self.kinds(out))
    def test_missing_input_rc2_unknown(self):
        rc, out = run(None, OK); self.assertEqual(rc, 2); self.assertEqual(out["verdict"], "UNKNOWN")
        rc, out = run(REG, None); self.assertEqual(rc, 2); self.assertEqual(out["verdict"], "UNKNOWN")
        rc, out = run(REG, {"samples": []}); self.assertEqual(rc, 2)

if __name__ == "__main__":
    unittest.main()
