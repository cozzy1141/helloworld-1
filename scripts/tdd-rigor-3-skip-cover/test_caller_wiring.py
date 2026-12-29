import importlib.util, os, pathlib, shutil, subprocess, tempfile, unittest
HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
spec = importlib.util.spec_from_file_location("green_gate_ci", ROOT/".github/scripts/green_gate_ci.py")
gg = importlib.util.module_from_spec(spec); spec.loader.exec_module(gg)
def sh(cwd, *a): subprocess.run(a, cwd=cwd, check=True, capture_output=True, text=True)
class T(unittest.TestCase):
    def test_caller_shadow_then_enforce(self):
        with tempfile.TemporaryDirectory() as d:
            sh(d, "git", "init", "-q"); sh(d, "git", "config", "user.email", "d@d"); sh(d, "git", "config", "user.name", "d")
            pathlib.Path(d, "a.txt").write_text("x\n"); sh(d, "git", "add", "."); sh(d, "git", "commit", "-qm", "base")
            base = subprocess.run(["git","rev-parse","HEAD"], cwd=d, capture_output=True, text=True).stdout.strip()
            dst = pathlib.Path(d, "scripts/tdd-rigor-3-skip-cover"); dst.mkdir(parents=True)
            shutil.copy(HERE/"skip_cover.py", dst/"skip_cover.py")
            pathlib.Path(d, "a_test.go").write_text('package a\nfunc T(){ t.Skip("") }\n')
            sh(d, "git", "add", "."); sh(d, "git", "commit", "-qm", "cand")
            old = os.getcwd(); os.chdir(d)
            try:
                os.environ.pop("SKIP_COVER_ENFORCE", None)
                r = gg.skip_cover_gate(base)
                self.assertEqual(r["status"], "shadow"); self.assertEqual(r["rc"], 0); self.assertIn("RED", r["out"])
                os.environ["SKIP_COVER_ENFORCE"] = "1"
                r = gg.skip_cover_gate(base)
                self.assertEqual(r["status"], "enforce"); self.assertEqual(r["rc"], 1)
            finally:
                os.chdir(old); os.environ.pop("SKIP_COVER_ENFORCE", None)
    def test_caller_absent_ok(self):
        with tempfile.TemporaryDirectory() as d:
            old = os.getcwd(); os.chdir(d)
            try:
                r = gg.skip_cover_gate("HEAD")
                self.assertEqual(r["status"], "absent"); self.assertEqual(r["rc"], 0)
            finally: os.chdir(old)
if __name__ == "__main__": unittest.main()
