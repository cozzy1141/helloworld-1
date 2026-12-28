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
if __name__ == "__main__":
    unittest.main()
