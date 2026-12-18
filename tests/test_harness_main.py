#!/usr/bin/env python3
"""统一入口 python3 -m harness：工具表 + argv 透传（子进程实测）。"""

from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

REPO_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_DIR))

import harness.__main__ as hm  # noqa: E402


class HarnessMainTest(unittest.TestCase):
    def _run(self, *args):
        return subprocess.run(
            [sys.executable, "-m", "harness", *args],
            cwd=REPO_DIR,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_no_args_usage(self):
        r = self._run()
        self.assertEqual(r.returncode, 2)
        self.assertIn("python3 -m harness <tool>", r.stderr)

    def test_unknown_tool(self):
        r = self._run("nosuchtool")
        self.assertEqual(r.returncode, 2)
        self.assertIn("可用工具", r.stderr)

    def test_help_passthrough(self):
        # --help 只让 argparse 打印帮助就退出，不做任何实际工作。
        for tool in ("env-report", "bench", "deploy-cf", "cred"):
            r = self._run(tool, "--help")
            self.assertEqual(r.returncode, 0, (tool, r.stderr))
            self.assertIn("usage:", r.stdout.lower() + r.stderr.lower())

    def test_cred_module_entry_help(self):
        # 回归：runpy 执行 harness.cred 时仓库根目录 sys.path 里没有 harness/，
        # cred.py 必须自己把同目录放进 sys.path，否则 import config 失败。
        r = self._run("cred", "--help")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("ModuleNotFoundError", r.stderr)
        self.assertIn("cred", (r.stdout + r.stderr).lower())

    def test_main_returns_2_without_args(self):
        self.assertEqual(hm.main([]), 2)
        self.assertEqual(hm.main(["nosuchtool"]), 2)

    def test_tools_table_covers_runnable_scripts(self):
        for tool in (
            "admin",
            "bridge-executor",
            "deploy-cf",
            "env-report",
            "bench",
            "login-start",
            "login-finish",
            "probe",
            "run-remote",
            "waf",
            "cred",
            "vault-backup",
            "proxy",
        ):
            self.assertIn(tool, hm.TOOLS)
            module = REPO_DIR / "harness" / f"{hm.TOOLS[tool]}.py"
            self.assertTrue(module.exists(), tool)


if __name__ == "__main__":
    unittest.main(verbosity=2)
