#!/usr/bin/env python3
"""bootstrap 失败分类：Requesting runtime 段归 staging_failed。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "harness"))

from harness.rotation import classify_bootstrap_failure as c  # noqa: E402


class TestClassifierStaging(unittest.TestCase):
    def test_staging_samples(self) -> None:
        for x in [
            "[colab-exec] Requesting runtime...",
            "Requesting runtime failed",
            "runtime allocation rejected",
            "runtime request timeout",
            "git staging failed",
        ]:
            self.assertEqual(c(x), "staging_failed", x)

    def test_priority_and_other(self) -> None:
        self.assertEqual(c("no live kernel requesting runtime"), "no_live_kernel")
        self.assertEqual(c("__BRIDGE_ERROR__ boom"), "bootstrap_cell_error")
        self.assertEqual(c("random failure"), "other")
        self.assertEqual(c(None), "other")


if __name__ == "__main__":
    unittest.main()
