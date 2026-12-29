import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "schema_collision_gate.py")

def run(doc, enforce=False):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "in.json")
        json.dump(doc, open(p, "w"))
        cmd = [sys.executable, GATE, "--input", p, "--json"] + (["--enforce"] if enforce else [])
        r = subprocess.run(cmd, capture_output=True, text=True)
        return r.returncode, json.loads(r.stdout or "{}")

def frag(owner="cand-a", version=2, policy="reject", fields=None, name="ci-envelope"):
    f = {"name": name, "schema_version": version, "owner": owner,
         "fields": fields if fields is not None else {"ok": "bool", "verdict": "string"}}
    if policy is not None:
        f["unknown_fields"] = policy
    return f

BASE = {"schemas": [frag(), frag("cand-b", fields={"run_id": "int"})],
        "entries": [{"schema": "ci-envelope", "schema_version": 2,
                     "fields": {"ok": True, "verdict": "pass", "run_id": 7}}]}

class T(unittest.TestCase):
    def kinds(self, o):
        return {v["kind"] for v in o["violations"]}

    def test_clean_merge_pass(self):
        rc, o = run(BASE, True)
        self.assertEqual((rc, o["verdict"]), (0, "PASS"))
        self.assertEqual(o["merged_fields"], 3)

    def test_same_field_different_type_rejected(self):
        doc = {"schemas": [frag(), frag("cand-b", fields={"ok": "string"})]}
        rc, o = run(doc)
        self.assertEqual((rc, o["verdict"]), (0, "FAIL"))  # shadow
        self.assertIn("field_type_collision", self.kinds(o))
        rc, o = run(doc, True)
        self.assertEqual(rc, 1)

    def test_same_name_two_versions_collision(self):
        doc = {"schemas": [frag(), frag("cand-b", version=3, fields={"x": "int"})]}
        rc, o = run(doc, True)
        self.assertEqual(rc, 1)
        self.assertIn("schema_version_collision", self.kinds(o))

    def test_unknown_policy_invalid_and_conflicting(self):
        rc, o = run({"schemas": [frag(policy="shrug")]}, True)
        self.assertIn("invalid_unknown_policy", self.kinds(o))
        doc = {"schemas": [frag(), frag("cand-b", policy="allow", fields={"x": "int"})]}
        rc, o = run(doc, True)
        self.assertIn("unknown_policy_collision", self.kinds(o))

    def test_entry_unknown_field_reject_vs_allow(self):
        entry = {"schema": "ci-envelope", "schema_version": 2,
                 "fields": {"ok": True, "surprise": 1}}
        rc, o = run({"schemas": [frag()], "entries": [entry]}, True)
        self.assertEqual(rc, 1)
        self.assertIn("unknown_field", self.kinds(o))
        # absent policy defaults to reject
        rc, o = run({"schemas": [frag(policy=None)], "entries": [entry]}, True)
        self.assertIn("unknown_field", self.kinds(o))
        rc, o = run({"schemas": [frag(policy="allow")], "entries": [entry]}, True)
        self.assertEqual((rc, o["verdict"]), (0, "PASS"))

    def test_entry_version_mismatch_and_undeclared(self):
        e = {"schema": "ci-envelope", "schema_version": 1, "fields": {"ok": True}}
        rc, o = run({"schemas": [frag()], "entries": [e]}, True)
        self.assertIn("entry_version_mismatch", self.kinds(o))
        e2 = {"schema": "nope", "schema_version": 2, "fields": {}}
        rc, o = run({"schemas": [frag()], "entries": [e2]}, True)
        self.assertIn("undeclared_schema", self.kinds(o))

    def test_entry_type_mismatch_bool_is_not_int(self):
        e = {"schema": "ci-envelope", "schema_version": 2, "fields": {"ok": 1}}
        rc, o = run({"schemas": [frag()], "entries": [e]}, True)
        self.assertIn("entry_type_mismatch", self.kinds(o))
        rc, o = run({"schemas": [frag(fields={"ok": "boolean"})]}, True)
        self.assertIn("unknown_type", self.kinds(o))

    def test_any_wildcard_merges_to_concrete(self):
        doc = {"schemas": [frag(fields={"ok": "any"}), frag("cand-b", fields={"ok": "bool"})],
               "entries": [{"schema": "ci-envelope", "schema_version": 2, "fields": {"ok": True}}]}
        rc, o = run(doc, True)
        self.assertEqual((rc, o["verdict"]), (0, "PASS"))

    def test_bad_input_rc2_unknown_never_pass(self):
        for doc in ({"schemas": []}, {"schemas": "nope"},
                    {"schemas": [{"name": "x"}]},
                    {"schemas": [frag(version=True)]},
                    {"schemas": [frag(version=0)]},
                    {"schemas": [frag()], "entries": [{"schema": "ci-envelope"}]}):
            rc, o = run(doc, True)
            self.assertEqual((rc, o["verdict"]), (2, "UNKNOWN"), doc)

if __name__ == "__main__":
    unittest.main()
