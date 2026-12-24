#!/usr/bin/env python3
import json, subprocess, sys, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).parent
SCRIPT = HERE / "gate_inventory_gate.py"

class T(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory(); self.root = Path(self.td.name)
        (self.root / "scripts").mkdir()
    def tearDown(self): self.td.cleanup()
    def gate(self, name, sub="scripts"):
        p = self.root / sub / name; p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("# gate\n"); return p
    def reg(self, entries):
        p = self.root / "reg.json"; p.write_text(json.dumps({"entries": entries})); return p
    def invoke(self, *extra, registry=None, root=None):
        r = subprocess.run([sys.executable, str(SCRIPT), "--root", str(root or self.root),
                            "--registry", str(registry or self.root / "reg.json"),
                            "--json", *extra], capture_output=True, text=True)
        return r.returncode, json.loads(r.stdout) if r.stdout.strip() else {}

    def test_green_exact_match(self):
        self.gate("alpha_gate.py"); self.gate("beta_gate.py")
        self.reg([{"gate": "alpha_gate", "owner": "u4"}, {"gate": "beta_gate.py", "owner": "u4"}])
        rc, o = self.invoke("--enforce")
        self.assertEqual((rc, o["status"], o["scripts"], o["registered"]), (0, "GREEN", 2, 2))

    def test_orphan_shadow_rc0_enforce_rc1(self):
        self.gate("alpha_gate.py"); self.gate("orphan_gate.py")
        self.reg([{"gate": "alpha_gate", "owner": "u4"}])
        rc, o = self.invoke(); self.assertEqual(rc, 0); self.assertIn("orphan_gate:orphan_gate", o["violations"])
        rc, o = self.invoke("--enforce"); self.assertEqual(rc, 1)

    def test_ghost_entry(self):
        self.gate("alpha_gate.py")
        self.reg([{"gate": "alpha_gate", "owner": "u4"}, {"gate": "ghost_gate", "owner": "u4"}])
        rc, o = self.invoke("--enforce")
        self.assertEqual(rc, 1); self.assertIn("ghost_gate:ghost_entry", o["violations"])

    def test_duplicate_entry_and_missing_owner(self):
        self.gate("alpha_gate.py")
        self.reg([{"gate": "alpha_gate", "owner": "u4"}, {"gate": "alpha_gate"}])
        rc, o = self.invoke("--enforce")
        self.assertEqual(rc, 1)
        self.assertTrue(any("duplicate" in v for v in o["violations"]))
        self.assertTrue(any("missing_gate_or_owner" in v for v in o["violations"]))

    def test_duplicate_script_stem(self):
        self.gate("alpha_gate.py"); self.gate("alpha_gate.py", "other")
        self.reg([{"gate": "alpha_gate", "owner": "u4"}])
        rc, o = self.invoke("--enforce")
        self.assertEqual(rc, 1); self.assertTrue(any("duplicate_script" in v for v in o["violations"]))

    def test_missing_registry_unknown_rc2(self):
        self.gate("alpha_gate.py")
        rc, o = self.invoke(registry=self.root / "nope.json")
        self.assertEqual((rc, o["status"]), (2, "UNKNOWN"))

    def test_no_scripts_unknown_rc2(self):
        self.reg([{"gate": "alpha_gate", "owner": "u4"}])
        rc, o = self.invoke()
        self.assertEqual((rc, o["status"]), (2, "UNKNOWN"))

    def test_excludes_tests_hidden_vendor_and_extra_glob(self):
        self.gate("alpha_gate.py"); self.gate("test_alpha_gate.py")
        self.gate("hidden_gate.py", ".hidden"); self.gate("vend_gate.py", "vendor")
        self.gate("codestruct.py")
        self.reg([{"gate": "alpha_gate", "owner": "u4"}, {"gate": "codestruct", "owner": "u4"}])
        rc, o = self.invoke("--enforce", "--discover-glob", "codestruct.py")
        self.assertEqual((rc, o["status"], o["scripts"]), (0, "GREEN", 2))

if __name__ == "__main__":
    unittest.main()
