#!/usr/bin/env python3
import json, subprocess, sys, tempfile, unittest
from pathlib import Path
GATE = Path(__file__).with_name("table_triplet_gate.py")

class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory(); self.root = Path(self.d.name)
        (self.root/"mig.go").write_text('package x\nconst q=`CREATE TABLE IF NOT EXISTS widgets (id INTEGER)`\n')
        for n in ("writer.go","reader.go","recon.go"):
            (self.root/n).write_text(f"package x // widgets {n}\n")
        self.reg = self.root/"registry.json"
    def tearDown(self): self.d.cleanup()
    def run_gate(self, entries, *extra, existing=None):
        self.reg.write_text(json.dumps({"entries": entries, "existing_tables": existing or []}))
        r = subprocess.run([sys.executable, str(GATE), "--root", str(self.root),
                            "--registry", str(self.reg), "--json", *extra],
                           capture_output=True, text=True)
        return r.returncode, json.loads(r.stdout) if r.stdout.strip() else {}
    def good(self): return {"table":"widgets","writer":"writer.go","reader":"reader.go","reconcile":"recon.go","owner":"bridge"}
    def kinds(self, out): return {v["kind"] for v in out.get("violations", [])}

    def test_green_triplet(self):
        rc, out = self.run_gate([self.good()], "--enforce")
        self.assertEqual(rc, 0); self.assertEqual(out["verdict"], "GREEN"); self.assertEqual(out["tables"], 1)
    def test_unregistered_table_shadow_rc0_enforce_rc1(self):
        rc, out = self.run_gate([])
        self.assertEqual(rc, 0); self.assertIn("unregistered_table", self.kinds(out))
        rc, out = self.run_gate([], "--enforce"); self.assertEqual(rc, 1)
    def test_missing_reader(self):
        e = self.good(); e["reader"] = ""
        rc, out = self.run_gate([e], "--enforce")
        self.assertEqual(rc, 1); self.assertIn("missing_triplet", self.kinds(out))
    def test_ref_file_missing(self):
        e = self.good(); e["writer"] = "nope.go"
        rc, out = self.run_gate([e], "--enforce")
        self.assertEqual(rc, 1); self.assertIn("ref_missing_file", self.kinds(out))
    def test_ref_no_mention(self):
        (self.root/"reader.go").write_text("package x // nothing\n")
        rc, out = self.run_gate([self.good()], "--enforce")
        self.assertEqual(rc, 1); self.assertIn("ref_no_mention", self.kinds(out))
    def test_ghost_and_duplicate(self):
        g = {"table":"ghosts","writer":"writer.go","reader":"reader.go","reconcile":"recon.go"}
        rc, out = self.run_gate([self.good(), self.good(), g], "--enforce")
        self.assertEqual(rc, 1); self.assertIn("duplicate", self.kinds(out)); self.assertIn("ghost_entry", self.kinds(out))
    def test_existing_table_exempt_from_create_but_triplet_checked(self):
        e = {"table":"legacy","writer":"writer.go","reader":"reader.go","reconcile":"recon.go"}
        for n in ("writer.go","reader.go","recon.go"):
            (self.root/n).write_text(f"package x // widgets legacy {n}\n")
        rc, out = self.run_gate([self.good(), e], "--enforce", existing=["legacy"])
        self.assertEqual(rc, 0, out)
    def test_missing_registry_rc2_unknown(self):
        r = subprocess.run([sys.executable, str(GATE), "--root", str(self.root),
                            "--registry", str(self.root/"absent.json"), "--json"],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 2); self.assertEqual(json.loads(r.stdout)["verdict"], "UNKNOWN")

if __name__ == "__main__": unittest.main()
