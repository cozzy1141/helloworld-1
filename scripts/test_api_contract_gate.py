#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "api_contract_gate.py")

def run(base, cur, enforce=False, today=None):
    with tempfile.TemporaryDirectory() as d:
        bp, cp = os.path.join(d, "base.json"), os.path.join(d, "cur.json")
        with open(bp, "w") as f: json.dump(base, f)
        with open(cp, "w") as f: json.dump(cur, f)
        cmd = [sys.executable, GATE, "--baseline", bp, "--current", cp, "--json"]
        if enforce: cmd.append("--enforce")
        if today: cmd += ["--today", today]
        p = subprocess.run(cmd, capture_output=True, text=True)
        return p.returncode, json.loads(p.stdout)

def entry(**kw):
    e = {"name": "GET /api/tasks", "owner": "bridge",
         "request_fields": [{"name": "limit", "type": "int", "required": False}],
         "response_fields": [{"name": "id", "type": "string", "required": True},
                             {"name": "state", "type": "string", "required": True}],
         "status_codes": [200, 404]}
    e.update(kw); return e

def base(*entries): return {"entries": list(entries) or [entry()]}
def cur(*eps): return {"endpoints": list(eps) or [entry()]}
def kinds(out): return [v["kind"] for v in out["violations"]]

class T(unittest.TestCase):
    def test_identical_and_additive_pass(self):
        e = entry()
        e["response_fields"] = e["response_fields"] + [
            {"name": "owner", "type": "string", "required": False}]
        e["request_fields"] = e["request_fields"] + [
            {"name": "cursor", "type": "string", "required": False}]
        e["status_codes"] = [200, 404, 429]
        rc, out = run(base(), cur(e), enforce=True)
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))

    def test_removed_endpoint_and_unregistered(self):
        rc, out = run(base(), cur(entry(name="GET /api/other")))
        self.assertEqual((rc, out["verdict"]), (0, "FAIL"))  # shadow
        self.assertIn("removed_endpoint", kinds(out))
        self.assertIn("unregistered_endpoint", kinds(out))
        rc, _ = run(base(), cur(entry(name="GET /api/other")), enforce=True)
        self.assertEqual(rc, 1)

    def test_deprecated_removal_only_after_sunset(self):
        dep = entry(deprecated={"sunset": "2026-12-01", "replacement": "GET /api/v2/tasks"})
        other = entry(name="GET /api/v2/tasks")
        rc, out = run(base(dep, other), cur(other), enforce=True, today="2026-12-25")
        self.assertEqual((rc, out["verdict"]), (0, "PASS"))
        rc, out = run(base(dep, other), cur(other), enforce=True, today="2026-11-01")
        self.assertEqual(rc, 1); self.assertIn("removed_endpoint", kinds(out))
        # still serving past sunset is also a violation
        rc, out = run(base(dep), cur(entry()), enforce=True, today="2026-12-25")
        self.assertEqual(rc, 1); self.assertIn("deprecated_past_sunset", kinds(out))

    def test_removed_or_retyped_response_field(self):
        e = entry(); e["response_fields"] = [{"name": "id", "type": "int", "required": True}]
        rc, out = run(base(), cur(e), enforce=True)
        self.assertEqual(rc, 1)
        self.assertIn("removed_response_field", kinds(out))
        self.assertIn("response_field_type_changed", kinds(out))

    def test_weakened_response_field(self):
        e = entry()
        e["response_fields"] = [dict(f, required=False) for f in e["response_fields"]]
        rc, out = run(base(), cur(e), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("weakened_response_field", kinds(out))

    def test_added_required_request_field_breaks_clients(self):
        e = entry()
        e["request_fields"] = [{"name": "limit", "type": "int", "required": True},
                               {"name": "tenant", "type": "string", "required": True}]
        rc, out = run(base(), cur(e), enforce=True)
        self.assertEqual(rc, 1)
        self.assertEqual(kinds(out).count("added_required_request_field"), 2)

    def test_removed_or_retyped_request_field(self):
        e = entry(); e["request_fields"] = [{"name": "limit", "type": "string", "required": False}]
        rc, out = run(base(), cur(e), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("request_field_type_changed", kinds(out))
        e = entry(); e["request_fields"] = []
        rc, out = run(base(), cur(e), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("removed_request_field", kinds(out))

    def test_removed_status_code(self):
        e = entry(); e["status_codes"] = [200]
        rc, out = run(base(), cur(e), enforce=True)
        self.assertEqual(rc, 1); self.assertIn("removed_status_code", kinds(out))

    def test_unknown_type_not_pass(self):
        for bad in (None, "", "unknown", "any"):
            e = entry()
            e["response_fields"] = [dict(f) for f in e["response_fields"]]
            e["response_fields"][0]["type"] = bad
            rc, out = run(base(), cur(e), enforce=True)
            self.assertEqual(rc, 1, bad); self.assertIn("unknown_type", kinds(out))

    def test_duplicate_and_missing_fields(self):
        bad = {"entries": [entry(), entry(), {"name": "GET /x"}]}
        rc, out = run(bad, cur(), enforce=True)
        self.assertEqual(rc, 1)
        self.assertIn("duplicate", kinds(out))
        self.assertIn("missing_fields", kinds(out))

    def test_bad_input_unknown_rc2(self):
        rc, out = run({"entries": []}, cur(), enforce=True)
        self.assertEqual((rc, out["verdict"]), (2, "UNKNOWN"))
        rc, out = run(base(), {"endpoints": []}, enforce=True)
        self.assertEqual((rc, out["verdict"]), (2, "UNKNOWN"))

if __name__ == "__main__":
    unittest.main()
