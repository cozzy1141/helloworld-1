#!/usr/bin/env python3
"""login_finish：只测参数校验路径（不调 OAuth、不碰网络）。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

# 注意：login_finish 在 import 时就拉起 google_auth_oauthlib 与
# mcp_server_colab_exec，见 test_login_start.py 的注释；同样懒加载。


class MainArgsTest(unittest.TestCase):
    def setUp(self):
        import login_finish as lf

        self.lf = lf

    def test_no_args_returns_2(self):
        with mock.patch.object(sys, "argv", ["login_finish.py"]):
            self.assertEqual(self.lf.main(), 2)

    def test_url_without_code_returns_2(self):
        with mock.patch.object(sys, "argv",
                               ["login_finish.py", "http://localhost:8765/?state=abc"]):
            self.assertEqual(self.lf.main(), 2)

    def test_empty_arg_returns_2(self):
        with mock.patch.object(sys, "argv", ["login_finish.py", ""]):
            self.assertEqual(self.lf.main(), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
