#!/usr/bin/env python3
"""SNT-4 再标定模块单测：手算对照 + 标红触发 + 边界退化 + params_v3 结构。

全部离线、临时目录、无网络；与仓库既有测试风格一致（unittest）。
"""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import lease_params as lp  # noqa: E402
import recalibrate as rc  # noqa: E402


def close(a: float, b: float, rel: float = 1e-9) -> bool:
    return math.isclose(a, b, rel_tol=rel, abs_tol=1e-12)


class HandCalcTest(unittest.TestCase):
    def test_young_daly_tau_handcalc(self):
        # 手算：τ = sqrt(2*C*M) = sqrt(2*10*8) = sqrt(160)
        self.assertTrue(close(rc.young_daly_tau(10.0, 8.0), math.sqrt(160.0)))
