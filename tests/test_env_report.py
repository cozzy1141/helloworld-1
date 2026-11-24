#!/usr/bin/env python3
"""env_report：命令执行、nvidia/torch 采集、host 证据。离线（mock 外部命令）。"""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import env_report as er  # noqa: E402


class RunTest(unittest.TestCase):
    def test_ok_command(self):
        rc, out = er._run(["echo", "hi"])
        self.assertEqual(rc, 0)
        self.assertIn("hi", out)

    def test_missing_command(self):
        rc, out = er._run(["definitely-not-a-real-cmd-xyz"])
        self.assertEqual(rc, -1)
        self.assertIn("not found", out)

    def test_timeout(self):
        with mock.patch.object(
            er.subprocess, "run", side_effect=subprocess.TimeoutExpired("x", 20)
        ):
            rc, out = er._run(["sleep", "30"], timeout=20)
        self.assertEqual(rc, -2)
        self.assertIn("timeout", out)

    def test_os_error(self):
        with mock.patch.object(er.subprocess, "run", side_effect=OSError("nope")):
            rc, out = er._run(["echo", "hi"])
        self.assertEqual(rc, -3)

    def test_read(self):
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "x.txt"
            f.write_text("  hello\n")
            self.assertEqual(er._read(str(f)), "hello")
        self.assertIsNone(er._read("/nonexistent/path/xyz"))


class CollectNvidiaTest(unittest.TestCase):
    def test_parses_rows(self):
        smi = "Tesla T4, 535.54, 15360 MiB, 100 MiB, 30, 10 W, " "1000 MHz, 7.5\n"
        with (
            mock.patch.object(er.shutil, "which", return_value="/usr/bin/nvidia-smi"),
            mock.patch.object(
                er, "_run", side_effect=[(0, smi), (0, "GPU 0: Tesla T4 (UUID: GPU-x)")]
            ),
        ):
            out = er.collect_nvidia()
        self.assertTrue(out["nvidia_smi_present"])
        self.assertEqual(len(out["gpus"]), 1)
        self.assertEqual(out["gpus"][0]["name"], "Tesla T4")
        self.assertEqual(out["gpus"][0]["compute_cap"], "7.5")
        self.assertEqual(out["gpus"][0]["memory_total"], "15360 MiB")

    def test_malformed_rows_skipped(self):
        with (
            mock.patch.object(er.shutil, "which", return_value=None),
            mock.patch.object(er, "_run", side_effect=[(0, "only, two\n"), (-1, "")]),
        ):
            out = er.collect_nvidia()
        self.assertFalse(out["nvidia_smi_present"])
        self.assertEqual(out["gpus"], [])


class CollectTorchTest(unittest.TestCase):
    def test_unavailable(self):
        with mock.patch.dict(sys.modules, {"torch": None}):
            out = er.collect_torch()
        self.assertFalse(out["available"])
        self.assertIn("reason", out)

    def test_available_no_cuda(self):
        cuda = SimpleNamespace(
            is_available=lambda: False,
            device_count=lambda: 0,
        )
        torch = SimpleNamespace(
            __version__="2.5.1",
            cuda=cuda,
            version=SimpleNamespace(cuda="12.1"),
            backends=SimpleNamespace(cudnn=SimpleNamespace(version=lambda: 8700)),
        )
        with mock.patch.dict(sys.modules, {"torch": torch}):
            out = er.collect_torch()
        self.assertTrue(out["available"])
        self.assertEqual(out["version"], "2.5.1")
        self.assertFalse(out["cuda_available"])
        self.assertEqual(out["device_count"], 0)
        self.assertNotIn("smoke_matmul_ok", out)


class CollectHostTest(unittest.TestCase):
    def test_keys_present(self):
        out = er.collect_host()
        for key in (
            "hostname",
            "python",
            "platform",
            "machine",
            "cpu_count",
            "ram_total_mib",
            "disk_root_total_gib",
            "disk_root_free_gib",
            "colab_env",
            "evidence_sources",
        ):
            self.assertIn(key, out)
        self.assertEqual(out["cpu_count"], __import__("os").cpu_count())
        self.assertTrue(out["python"].startswith("3.11"))

    def test_runtime_quirks_keys(self):
        out = er.collect_runtime_quirks()
        for key in (
            "content_dir_exists",
            "content_writable",
            "passwordless_sudo",
            "nvcc_present",
            "pip_freeze_count",
        ):
            self.assertIn(key, out)
        self.assertFalse(out["content_dir_exists"])  # 本机没有 /content


class MainTest(unittest.TestCase):
    def test_main_no_gpu_returns_3_and_writes_report(self):
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "env.json"
            argv = ["env_report.py", "--out", str(out), "--skip-net", "--quiet"]
            with mock.patch.object(sys, "argv", argv):
                rc = er.main()
            self.assertEqual(rc, 3)  # 服务器没有 GPU
            report = json.loads(out.read_text())
            self.assertEqual(report["schema"], er.SCHEMA)
            self.assertIn("host", report)
            self.assertIn("nvidia", report)
            self.assertIn("torch", report)
            self.assertFalse(report["verdict"]["is_gpu_runtime"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
