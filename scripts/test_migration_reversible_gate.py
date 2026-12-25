#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "migration_reversible_gate.py")

def run(reg, applied, extra=()):
    with tempfile.TemporaryDirectory() as d:
        rp, pp = os.path.join(d, "reg.json"), os.path.join(d, "applied.json")
        if reg is not None:
            open(rp, "w").write(json.dumps(reg))
        if applied is not None:
            open(pp, "w").write(json.dumps(applied))
        r = subprocess.run([sys.executable, GATE, "--registry", rp, "--applied", pp, "--json", *extra],
                           capture_output=True, text=True)
        try:
            out = json.loads(r.stdout)
        except Exception:
            out = {"raw": r.stdout, "err": r.stderr}
        return r.returncode, out

REG = {"entries": [
    {"id": "0001_tasks", "owner": "bridge", "up": "create tasks", "down": "drop tasks", "checksum": "aaa"},
    {"id": "0002_drop_legacy", "owner": "bridge", "up": "drop legacy", "irreversible": True,
     "irreversible_reason": "data already migrated", "backup_verified": True, "checksum": "bbb"}]}
OK = {"applied": [{"id": "0001_tasks", "checksum": "aaa"}, {"id": "0002_drop_legacy", "checksum": "bbb"}]}

class T(unittest.TestCase):
    def kinds(self, out):
        return {v["kind"] for v in out.get("violations", [])}
    def test_ok_enforce(self):
        rc, out = run(REG, OK, ["--enforce"]); self.assertEqual(rc, 0, out); self.assertEqual(out["violations"], [])
    def test_missing_down(self):
        reg = {"entries": [{"id": "0001_tasks", "owner": "b", "up": "x", "checksum": "aaa"}]}
        rc, out = run(reg, {"applied": [{"id": "0001_tasks", "checksum": "aaa"}]})
        self.assertEqual(rc, 0); self.assertIn("missing_down", self.kinds(out))
        rc, out = run(reg, {"applied": [{"id": "0001_tasks", "checksum": "aaa"}]}, ["--enforce"]); self.assertEqual(rc, 1)
    def test_irreversible_without_reason_or_backup(self):
        reg = {"entries": [{"id": "0001_x", "owner": "b", "up": "x", "irreversible": True, "checksum": "aaa"}]}
        rc, out = run(reg, {"applied": [{"id": "0001_x", "checksum": "aaa"}]}, ["--enforce"])
        self.assertEqual(rc, 1)
        self.assertIn("irreversible_without_reason", self.kinds(out))
        self.assertIn("irreversible_without_backup", self.kinds(out))
    def test_checksum_drift_and_unknown(self):
        rc, out = run(REG, {"applied": [{"id": "0001_tasks", "checksum": "zzz"}]}, ["--enforce"])
        self.assertEqual(rc, 1); self.assertIn("checksum_drift", self.kinds(out))
        rc, out = run(REG, {"applied": [{"id": "0001_tasks", "checksum": None}]}, ["--enforce"])
        self.assertEqual(rc, 1); self.assertIn("unknown_checksum", self.kinds(out))
    def test_unregistered_and_out_of_order(self):
        applied = {"applied": [{"id": "0002_drop_legacy", "checksum": "bbb"},
                               {"id": "0001_tasks", "checksum": "aaa"},
                               {"id": "9999_ghost", "checksum": "ccc"}]}
        rc, out = run(REG, applied, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("unregistered_migration", self.kinds(out)); self.assertIn("out_of_order", self.kinds(out))
    def test_duplicate_and_missing_fields(self):
        reg = {"entries": [{"id": "0001_tasks", "owner": "b", "up": "x", "down": "y", "checksum": "aaa"},
                           {"id": "0001_tasks", "up": "x", "down": "y"}]}
        rc, out = run(reg, OK, ["--enforce"]); self.assertEqual(rc, 1)
        self.assertIn("duplicate", self.kinds(out)); self.assertIn("missing_fields", self.kinds(out))
    def test_empty_up(self):
        reg = {"entries": [{"id": "0001_tasks", "owner": "b", "up": "  ", "down": "y", "checksum": "aaa"}]}
        rc, out = run(reg, {"applied": []}, ["--enforce"]); self.assertEqual(rc, 1); self.assertIn("empty_up", self.kinds(out))
    def test_missing_input_rc2(self):
        rc, out = run(None, OK); self.assertEqual(rc, 2); self.assertEqual(out["verdict"], "UNKNOWN")
        rc, out = run(REG, None); self.assertEqual(rc, 2)
        rc, out = run({"entries": []}, OK); self.assertEqual(rc, 2)
    def test_pending_not_applied_is_ok(self):
        # Registered but not yet applied is pending, not a ghost violation.
        rc, out = run(REG, {"applied": [{"id": "0001_tasks", "checksum": "aaa"}]}, ["--enforce"])
        self.assertEqual(rc, 0, out)

if __name__ == "__main__":
    unittest.main()
