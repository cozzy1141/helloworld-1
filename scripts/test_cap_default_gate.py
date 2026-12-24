import json, subprocess, sys, tempfile, unittest
from pathlib import Path
SCRIPT = Path(__file__).with_name("cap_default_gate.py")
def run(root, *args):
    p = subprocess.run([sys.executable, str(SCRIPT), "--root", str(root), "--json", *args], capture_output=True, text=True)
    return p.returncode, json.loads(p.stdout) if p.stdout.strip() else {}
class T(unittest.TestCase):
    def tree(self, files):
        d = tempfile.mkdtemp(); 
        for n, c in files.items():
            p = Path(d)/n; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(c)
        return d
    def test_shadow_reports_unsourced_cap_rc0(self):
        rc, r = run(self.tree({"a.go": "package a\nconst MaxSessions = 20\n"}))
        self.assertEqual(rc, 0); self.assertEqual(r["unsourced"], 1)
    def test_enforce_unsourced_rc1(self):
        rc, r = run(self.tree({"a.go": "package a\nvar defaultTimeout = 30\n"}), "--enforce")
        self.assertEqual(rc, 1); self.assertEqual(r["violations"][0]["name"], "defaultTimeout")
    def test_sourced_ok_enforce(self):
        rc, r = run(self.tree({"a.go": "package a\n// source: measured 2026-12-24 lease OOM\nconst MaxSessions = 20\n"}), "--enforce")
        self.assertEqual(rc, 0); self.assertEqual(r["sourced"], 1)
    def test_same_line_source_ok(self):
        rc, r = run(self.tree({"a.go": "package a\nconst BatchLimit = 4 // source: train sweet spot\n"}), "--enforce")
        self.assertEqual(rc, 0)
    def test_zero_unlimited_ok(self):
        rc, r = run(self.tree({"a.go": "package a\nconst MaxSessions = 0\n"}), "--enforce")
        self.assertEqual(rc, 0); self.assertEqual(r["total"], 0)
    def test_non_cap_ignored_and_test_files_excluded(self):
        rc, r = run(self.tree({"a.go": "package a\nconst Version = 3\n", "a_test.go": "package a\nconst MaxX = 9\n"}), "--enforce")
        self.assertEqual(rc, 0); self.assertEqual(r["total"], 0)
    def test_missing_root_rc2_unknown(self):
        rc, r = run("/nonexistent-xyz")
        self.assertEqual(rc, 2); self.assertEqual(r["status"], "UNKNOWN")
    def test_empty_tree_rc2_unknown(self):
        rc, r = run(self.tree({"readme.txt": "x"}))
        self.assertEqual(rc, 2); self.assertEqual(r["status"], "UNKNOWN")
if __name__ == "__main__":
    unittest.main()
