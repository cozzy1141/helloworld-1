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

    def test_tau_matrix_queue_quantiles_handcalc(self):
        # 手算（线性插值分位）：queue_s = 30,60,...,600 (20 条)，
        # q50: pos=0.5*19=9.5 → (qs[9]+qs[10])/2 = (300+330)/2 = 315
        # q90: pos=0.9*19=17.1 → 540 + 0.1*(570-540) = 543
        recs = [{"provider": "kaggle", "account": None, "duration_s": 60.0,
                 "died": False, "busy": True, "backend": "kaggle",
                 "queue_s": 30.0 * i} for i in range(1, 21)]
        tm = rc.tau_matrix(recs, lp.SEED, interrupt_cost_min=14.5)
        m = tm["matrix"]["kaggle"]
        self.assertEqual(m["queue_n"], 20)
        self.assertTrue(close(m["queue_q50_s"], 315.0))
        self.assertTrue(close(m["queue_q90_s"], 543.0))
        # 手算 Young–Daly：M = 均值(315s)/60 = 5.25min，τ = sqrt(2*14.5*5.25)
        self.assertTrue(close(m["young_daly_tau_s"], math.sqrt(2 * 14.5 * 5.25)))
        self.assertTrue(close(m["current_tau_s"], 240.0))

    def test_newsvendor_handcalc(self):
        # 手算：Cu=3, Co=1 → F*=0.75；分位点 0.5→14.5, 0.9→35.8，0.75 插值 = 14.5+0.625*(35.8-14.5)
        s = {"effective_duration_quantiles_min": {"0.5": 14.5, "0.9": 35.8},
             "total_sessions": 100, "window_days": 1}
        nv = rc.newsvendor_target(s, cost_underage=3.0, cost_overage=1.0)
        self.assertTrue(close(nv["critical_quantile"], 0.75))
        expect = 14.5 + (0.75 - 0.5) / (0.9 - 0.5) * (35.8 - 14.5)
        self.assertTrue(close(nv["base_load_min_per_session"], expect))
        self.assertTrue(close(nv["base_load_min_per_day"], expect * 100))


class PhiRecalibrationTest(unittest.TestCase):
    def test_handcalc_ratio_and_clamp(self):
        curve = [{"n": 10, "actual_rate": 0.3, "pred_mean": 0.2}]
        result = rc.recalibrate_phi(curve, current_phi=1.0)
        self.assertTrue(close(result["ratio"], 1.5))
        self.assertTrue(close(result["new"], 1.5))
        self.assertFalse(result["clamped"])

        extreme = rc.recalibrate_phi(
            [{"n": 10, "actual_rate": 1.0, "pred_mean": 0.1}], current_phi=1.0
        )
        self.assertTrue(close(extreme["ratio"], 10.0))
        self.assertTrue(close(extreme["new"], 2.0))
        self.assertTrue(extreme["clamped"])


class CalibrationRedFlagTest(unittest.TestCase):
    def test_red_flag_requires_bias_and_minimum_n(self):
        records = [
            {"provider": "colab", "account": None, "duration_s": 600.0,
             "busy": False, "died": True}
            for _ in range(5)
        ]
        curve = rc.calibration_curve(records, lp.SEED, n_bins=1, min_bin_n=5)
        self.assertEqual(len(curve), 1)
        self.assertGreater(abs(curve[0]["bias"]), 0.20)
        self.assertTrue(curve[0]["red"])
        phi = rc.recalibrate_phi(curve)
        self.assertEqual(phi["red_bins"], [0])
        self.assertIn("建议 Φ 再标定", phi["suggestion"])


class BoundaryCaseTest(unittest.TestCase):
    def test_empty_and_missing_inputs_are_stale(self):
        rul = rc.recalibrate_rul_guard({}, current=0.5)
        self.assertTrue(rul["stale"])
        self.assertEqual(rul["new"], 0.5)

        takeover = rc.recalibrate_takeover([], lp.SEED, current=0.8)
        self.assertTrue(takeover["stale"])
        self.assertEqual(takeover["new"], 0.8)

        phi = rc.recalibrate_phi([], current_phi=1.25)
        self.assertTrue(phi["stale"])
        self.assertEqual(phi["current"], 1.25)
        self.assertEqual(phi["new"], 1.25)

        nv = rc.newsvendor_target({"total_sessions": 0})
        self.assertTrue(nv["stale"])
        self.assertIsNone(nv["base_load_min_per_session"])

        self.assertEqual(rc.calibration_curve([], lp.SEED), [])

    def test_rul_and_takeover_clamp_at_boundaries(self):
        rul = rc.recalibrate_rul_guard(
            {"long_sessions": 10, "long_survived": 0}, current=0.5
        )
        self.assertEqual(rul["new"], 0.3)
        records = [
            {"provider": "colab", "account": None, "duration_s": 100000.0,
             "busy": False, "died": False}
        ]
        takeover = rc.recalibrate_takeover(records, lp.SEED, current=0.8)
        self.assertEqual(takeover["new"], 0.5)


class ParamsV3StructureTest(unittest.TestCase):
    def test_shadow_adapter_has_required_sections(self):
        result = rc.run_recalibration(
            lp.SEED,
            [],
            {"total_sessions": 0},
        )
        v3 = result["params_v3"]
        self.assertEqual(v3["schema"], "params_v3")
        self.assertEqual(v3["version"], 3)
        self.assertTrue(v3["shadow_only"])
        self.assertEqual(set(v3["dispatch"]), {
            "phi", "rul_guard_survival", "takeover_quantile"
        })
        self.assertEqual(set(v3["newsvendor"]), {
            "critical_quantile", "base_load_min_per_session", "base_load_min_per_day"
        })
        self.assertEqual(set(v3["providers"]), set(lp.SEED["providers"]))
        self.assertEqual(set(v3["frailty"]), set(lp.SEED["accounts"]))
        self.assertEqual(set(v3["tau_matrix_s"]), set(lp.SEED["tau_s"]))
        self.assertTrue(all(item["shadow_only"] for item in result["items"]))
        self.assertTrue(result["tau_matrix"]["shadow_only"])
        self.assertTrue(all(
            item["shadow_only"] for item in result["tau_matrix"]["matrix"].values()
        ))
        self.assertEqual(v3["baseline"]["p3_effective_min_per_day"], 16456.0)
