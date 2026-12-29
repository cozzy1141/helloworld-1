import importlib.util, io, time, unittest
from contextlib import redirect_stdout
from pathlib import Path
spec = importlib.util.spec_from_file_location("gg", Path(__file__).with_name("green_gate_ci.py"))
gg = importlib.util.module_from_spec(spec); spec.loader.exec_module(gg)
class RunTimeout(unittest.TestCase):
    def test_timeout_bounded_124(self):
        buf = io.StringIO(); t0 = time.time()
        with redirect_stdout(buf):
            r = gg.run("sleep 5", timeout=1, stage="mutation")
        self.assertLess(time.time()-t0, 4)
        self.assertEqual(r["rc"], 124)
        self.assertIn("TIMEOUT", r["out"])
        self.assertIn("mutation", buf.getvalue())
    def test_fast_cmd_ok_and_progress(self):
        buf = io.StringIO()
        with redirect_stdout(buf):
            r = gg.run("echo hi", timeout=10, stage="build")
        self.assertEqual(r["rc"], 0); self.assertIn("hi", r["out"])
        self.assertIn("build", buf.getvalue())
class MutationCmd(unittest.TestCase):
    def test_diff_mode_default(self):
        cmd = gg.mutation_cmd("abc123", 90.0, [], ["./internal/dash"])
        self.assertIn("gremlins unleash --diff abc123", cmd)
        self.assertIn("--timeout-coefficient 2", cmd)
        self.assertIn("--threshold-efficacy 90.0", cmd)
        # diff 模式带改动包 positional 限 walk, 防整仓 coverage 基线被存量红包拖死 rc1
        self.assertTrue(cmd.endswith("./internal/dash"))
    def test_explicit_pkgs_no_diff(self):
        cmd = gg.mutation_cmd("abc123", 85.0, ["./internal/verdict"])
        self.assertNotIn("--diff", cmd)
        self.assertTrue(cmd.endswith("./internal/verdict"))
    def test_exit20_skipped_not_fail(self):
        self.assertEqual(gg.mutation_status(20), "skipped")
        self.assertEqual(gg.mutation_status(0), "pass")
        self.assertEqual(gg.mutation_status(124), "timeout")
        self.assertEqual(gg.mutation_status(1), "fail")
if __name__ == "__main__":
    unittest.main()
