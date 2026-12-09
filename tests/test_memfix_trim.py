#!/usr/bin/env python3
"""memfix r2：rotation 自观测/回收 helpers 的离线测试。

覆盖 _rss_mb 读取、malloc_trim 在 glibc 缺失/失败时安全 no-op、gc_and_trim 接线。
不依赖真实 /proc 布局之外的系统状态。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation_controller as rc  # noqa: E402


class RssMbTest(unittest.TestCase):
    def test_reads_vmrss_in_mb(self):
        with tempfile.TemporaryDirectory() as tmp:
            status = Path(tmp) / "status"
            status.write_text(
                "Name:\tpython3\n"
                "VmPeak:\t  999999 kB\n"
                "VmRSS:\t  204800 kB\n"
                "Threads:\t10\n"
            )
            self.assertEqual(rc._rss_mb(str(status)), 200)

    def test_missing_file_returns_none(self):
        self.assertIsNone(rc._rss_mb("/nonexistent/proc/self/status"))

    def test_no_vmrss_returns_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            status = Path(tmp) / "status"
            status.write_text("Name:\tpython3\n")
            self.assertIsNone(rc._rss_mb(str(status)))


class MallocTrimTest(unittest.TestCase):
    def test_missing_glibc_is_safe_noop(self):
        with mock.patch.object(rc, "_load_libc", lambda: None):
            self.assertFalse(rc.malloc_trim())  # 不抛异常即达标

    def test_libc_without_symbol_is_safe_noop(self):
        class _NoTrim:
            pass

        with mock.patch.object(rc, "_load_libc", lambda: _NoTrim()):
            self.assertFalse(rc.malloc_trim())

    def test_normal_glibc_does_not_raise(self):
        # 真 libc：有 malloc_trim 就返回 True，非 glibc 环境返回 False；都不得抛。
        self.assertIsInstance(rc.malloc_trim(), bool)

    def test_failure_is_swallowed(self):
        class _Boom:
            def malloc_trim(self, _n):
                raise OSError("boom")

        with mock.patch.object(rc, "_load_libc", lambda: _Boom()):
            self.assertFalse(rc.malloc_trim())


class GcAndTrimTest(unittest.TestCase):
    def test_calls_trim_and_returns_rss(self):
        called = {"trim": False}
        with (
            mock.patch.object(rc, "malloc_trim", lambda: called.__setitem__("trim", True) or True),
            mock.patch.object(rc, "_rss_mb", lambda path="/proc/self/status": 123),
        ):
            self.assertEqual(rc.gc_and_trim(), 123)
        self.assertTrue(called["trim"], "gc_and_trim 必须调 malloc_trim")


if __name__ == "__main__":
    unittest.main()
