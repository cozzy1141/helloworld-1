#!/usr/bin/env python3
"""run_remote：main 的参数校验 + 远端退出码/产物回传（_run_on_colab mock）。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

# 注意：run_remote 在 import 时就执行 colab_auth.install() 并拉起
# mcp_server_colab_exec.server，见 test_login_start.py 的注释；同样懒加载。


class MainTest(unittest.TestCase):
    def setUp(self):
        import run_remote as rm

        self.rm = rm

    def test_no_args_returns_2(self):
        with mock.patch.object(sys, "argv", ["run_remote.py"]):
            self.assertEqual(self.rm.main(), 2)

    def test_template_executes_locally(self):
        import io
        from contextlib import redirect_stdout

        with tempfile.TemporaryDirectory() as d:
            art = Path(d) / "out.json"
            art.write_text('{"v": 7}')
            code = self.rm.REMOTE_TEMPLATE.format(src="print('hi')", name="s.py",
                                             argv=["--out", str(art)])
            buf = io.StringIO()
            with redirect_stdout(buf):
                exec(compile(code, "remote", "exec"), {"__name__": "__main__"})
        self.assertIn("__PI_ARTIFACT__ " + str(art), buf.getvalue())
        self.assertIn("__PI_EXIT__ 0", buf.getvalue())

    def _run_main(self, stdout, exit_code=0):
        with tempfile.TemporaryDirectory() as d:
            script = Path(d) / "job.py"
            script.write_text("print('x')")
            creds = mock.Mock()
            creds.expiry = "2026-11-24T00:00:00Z"
            old = os.getcwd()
            os.chdir(d)
            try:
                with mock.patch.object(sys, "argv",
                                       ["run_remote.py", str(script), "--quick"]), \
                        mock.patch.object(self.rm, "get_credentials",
                                          return_value=creds), \
                        mock.patch.object(self.rm, "_run_on_colab",
                                          return_value=(stdout, "", exit_code)):
                    return self.rm.main(), Path(d)
            finally:
                os.chdir(old)

    def test_main_returns_remote_rc(self):
        rc, _d = self._run_main("hello\n__PI_EXIT__ 0\n")
        self.assertEqual(rc, 0)

    def test_main_remote_failure_rc(self):
        rc, _d = self._run_main("boom\n__PI_EXIT__ 3\n", exit_code=0)
        self.assertEqual(rc, 3)

    def test_main_artifact_written(self):
        with tempfile.TemporaryDirectory() as d:
            script = Path(d) / "job.py"
            script.write_text("print('x')")
            creds = mock.Mock()
            creds.expiry = "2026-11-24T00:00:00Z"
            old = os.getcwd()
            os.chdir(d)
            try:
                stdout = "__PI_ARTIFACT__ /tmp/out.json\n{\"k\": 1}\n__PI_ARTIFACT_END__\n__PI_EXIT__ 0\n"
                with mock.patch.object(sys, "argv", ["run_remote.py", str(script)]), \
                        mock.patch.object(self.rm, "get_credentials", return_value=creds), \
                        mock.patch.object(self.rm, "_run_on_colab",
                                          return_value=(stdout, "", 0)):
                    rc = self.rm.main()
                self.assertEqual(rc, 0)
                saved = json.loads((Path(d) / "results" / "job.remote.json").read_text())
                self.assertEqual(saved, {"k": 1})
            finally:
                os.chdir(old)


if __name__ == "__main__":
    unittest.main(verbosity=2)
