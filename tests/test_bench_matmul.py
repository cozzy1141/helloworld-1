#!/usr/bin/env python3
"""bench_matmul：matmul/带宽/启动延迟，全部用 FakeTorch（离线、零 GPU）。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import bench_matmul as bm  # noqa: E402


class FakeTensor:
    def __init__(self, n=1):
        self._n = n

    def __matmul__(self, other):
        return FakeTensor(self._n)

    def add_(self, v):
        return self

    def copy_(self, src):
        return self

    def numel(self):
        return self._n


class FakeTorch:
    float16 = "float16"
    float32 = "float32"
    bfloat16 = "bfloat16"
    __version__ = "2.5.1"

    def __init__(self, *, oom=False):
        self._oom = oom
        self.cuda = SimpleNamespace(
            is_available=lambda: True,
            synchronize=lambda: None,
            get_device_name=lambda i: "Tesla T4",
            get_device_properties=lambda i: SimpleNamespace(total_memory=16 * 1024**3),
        )
        self.version = SimpleNamespace(cuda="12.1")

    def randn(self, *shape, device=None, dtype=None):
        if self._oom:
            raise RuntimeError("out of memory")
        return FakeTensor(shape[0] if shape else 1)

    def empty(self, n, dtype=None, device=None):
        if self._oom:
            raise RuntimeError("out of memory")
        return FakeTensor(n)

    def empty_like(self, t):
        return FakeTensor(t._n)

    def zeros(self, n, device=None):
        return FakeTensor(n)


class BenchTest(unittest.TestCase):
    def test_matmul_row(self):
        rows = bm.bench_matmul(FakeTorch(), "float16", [64, 128], 2)
        self.assertEqual(len(rows), 2)
        for row, n in zip(rows, [64, 128], strict=True):
            self.assertEqual(row["size"], n)
            self.assertEqual(row["dtype"], "float16")
            self.assertEqual(row["iters"], 2)
            # FakeTensor 是瞬时操作，毫秒数可能四舍五入成 0；看 TFLOP/s 是否算出。
            self.assertGreaterEqual(row["best_ms"], 0)
            self.assertGreater(row["best_tflops"], 0)
            self.assertGreaterEqual(row["median_ms"], row["best_ms"])

    def test_matmul_oom_skipped(self):
        rows = bm.bench_matmul(FakeTorch(oom=True), "float16", [4096], 2)
        self.assertEqual(len(rows), 1)
        self.assertIn("skipped", rows[0])
        self.assertIn("out of memory", rows[0]["skipped"])

    def test_bandwidth(self):
        out = bm.bench_bandwidth(FakeTorch(), mib=64, iters=3)
        self.assertEqual(out["size_mib"], 64)
        self.assertGreater(out["effective_gib_per_s"], 0)
        self.assertGreaterEqual(out["best_ms"], 0)  # FakeTensor 瞬时完成，可能为 0

    def test_bandwidth_oom(self):
        out = bm.bench_bandwidth(FakeTorch(oom=True))
        self.assertIn("skipped", out)

    def test_launch_overhead(self):
        out = bm.bench_launch_overhead(FakeTorch(), iters=5)
        self.assertEqual(out["iters"], 5)
        self.assertGreaterEqual(out["us_per_launch"], 0)
        self.assertGreaterEqual(out["first_call_ms"], 0)

    def test_sync_no_cuda(self):
        torch = FakeTorch()
        torch.cuda.is_available = lambda: False
        bm._sync(torch)  # 不应抛错、不调 synchronize


class MainTest(unittest.TestCase):
    def test_main_no_torch_returns_3(self):
        with (
            mock.patch.dict(sys.modules, {"torch": None}),
            mock.patch.object(sys, "argv", ["bench_matmul.py", "--quick"]),
        ):
            self.assertEqual(bm.main(), 3)

    def test_main_no_cuda_returns_3(self):
        torch = FakeTorch()
        torch.cuda.is_available = lambda: False
        with (
            mock.patch.dict(sys.modules, {"torch": torch}),
            mock.patch.object(sys, "argv", ["bench_matmul.py", "--quick"]),
        ):
            self.assertEqual(bm.main(), 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
