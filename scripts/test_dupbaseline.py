import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "dupbaseline.py")
BLOCK = "\n".join(f"x{i} := compute{i}(a, b) + {i}" for i in range(10)) + "\n"

def run(root, *args):
    p = subprocess.run([sys.executable, SCRIPT, "--root", root, *args],
                       capture_output=True, text=True)
    return p.returncode, json.loads(p.stdout) if p.stdout.strip() else {}

class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
    def w(self, name, text):
        p = os.path.join(self.d, name); os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "w").write(text)
    def test_dup_found_shadow_rc0(self):
        self.w("a.go", "package a\n" + BLOCK); self.w("b.go", "package b\n" + BLOCK)
        rc, r = run(self.d); self.assertEqual(rc, 0)
        self.assertGreaterEqual(r["dup_clusters"], 1); self.assertGreater(r["dup_pct"], 0)
    def test_no_dup(self):
        self.w("a.go", "package a\n" + BLOCK)
        rc, r = run(self.d); self.assertEqual(rc, 0); self.assertEqual(r["dup_clusters"], 0)
    def test_whitespace_comment_insensitive(self):
        self.w("a.go", BLOCK); self.w("b.go", BLOCK.replace(" := ", ":=  ") )
        rc, r = run(self.d); self.assertGreaterEqual(r["dup_clusters"], 1)
    def test_enforce_threshold_rc1(self):
        self.w("a.go", BLOCK); self.w("b.go", BLOCK)
        rc, r = run(self.d, "--enforce", "--max-dup-pct", "1"); self.assertEqual(rc, 1)
    def test_baseline_regression_rc1(self):
        self.w("a.go", BLOCK)
        base = os.path.join(self.d, "base.json")
        rc, r = run(self.d, "--write-baseline", base); self.assertEqual(rc, 0)
        self.w("b.go", BLOCK); self.w("c.go", BLOCK)
        rc, r = run(self.d, "--baseline", base); self.assertEqual(rc, 1)
        self.assertEqual(r["verdict"], "REGRESSION")
    def test_missing_root_rc2_unknown(self):
        rc, r = run(os.path.join(self.d, "nope"))
        self.assertEqual(rc, 2); self.assertEqual(r["verdict"], "UNKNOWN")
    def test_excludes_hidden_and_test_optional(self):
        self.w(".gopath/x.go", BLOCK); self.w("a.go", BLOCK)
        rc, r = run(self.d); self.assertEqual(r["files"], 1)
if __name__ == "__main__": unittest.main()
