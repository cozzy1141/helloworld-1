#!/usr/bin/env python3
"""SNT-2 危害估计器定向测试：合成回收、参数表格式、零死亡层、边界。"""
from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import snt2_hazard_estimator as est  # noqa: E402
import snt2_hazard_synth as synth  # noqa: E402

SEED = 20261204
N = 600
FIT_KW = {"eb_rounds": 2, "theta_var": 1.0}


def _fit():
    rows = synth.generate_records(seed=SEED, n=N)
    recs = [est.parse_record(r) for r in rows]
    return recs, est.estimate_records(recs, fit_kw=FIT_KW).parameters


class SyntheticRecoveryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.recs, cls.params = _fit()
        cls.prov = cls.params["providers"]["colab"]

    def test_total_hazard_recovery_per_segment(self):
        """d>=40 的段总危害回收相对误差 <30%；真值落入估计区间（99% CI）。"""
        t = synth.truth()
        hc = self.prov["hazard_by_cause"]
        dseg = self.prov["deaths_by_segment_cause"]
        checked = 0
        for s in range(est.N_SEGMENTS):
            d = sum(dseg[s].values())
            true_tot = t["h_platform_cap"][s] + t["h_recycled_1006"][s]
            est_tot = hc["platform_cap"][s] + hc["recycled_1006"][s]
            if d < 40:
                continue
            checked += 1
            rel = abs(est_tot - true_tot) / true_tot
            self.assertLess(rel, 0.30, f"seg {s}: rel err {rel:.3f}")
            se = est_tot / math.sqrt(d)  # 相对误差 ≈ 1/√d
            lo, hi = est_tot - 2.576 * se, est_tot + 2.576 * se
            self.assertLessEqual(lo, true_tot, f"seg {s}: truth below CI")
            self.assertGreaterEqual(hi, true_tot, f"seg {s}: truth above CI")
        self.assertGreaterEqual(checked, 5, "有效校验段太少")

    def test_covariate_direction(self):
        b = self.params["betas"]["colab"]
        self.assertGreater(b["busy"], 0.3)          # 真值 ln2≈0.693
        self.assertLess(abs(b["busy"] - synth.BETA_BUSY), 0.35)
        self.assertGreater(b["starts24"], 0.005)     # 真值 0.02
        self.assertGreater(b["load"], 0.05)          # 真值 0.30

    def test_frailty_shrinks_toward_one(self):
        fr = self.params["frailty"]["colab"]
        self.assertTrue(fr)
        for u in fr.values():
            self.assertGreaterEqual(u, 0.25)
            self.assertLessEqual(u, 4.0)


class ParameterTableFormatTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.recs, cls.params = _fit()

    def test_h1_isomorphic_shape(self):
        p = self.params
        self.assertEqual(p["format"], est.PARAM_FORMAT)
        self.assertEqual(p["version"], 2)
        self.assertEqual(p["bucket_edges_min"], list(est.SEGMENT_EDGES_MIN))
        self.assertEqual(len(p["segment_lengths_min"]), est.N_SEGMENTS)
        prov = p["providers"]["colab"]
        for c in est.CAUSES:
            self.assertEqual(len(prov["hazard_by_cause"][c]), est.N_SEGMENTS)
        self.assertEqual(len(prov["hazard_total"]), est.N_SEGMENTS)
        self.assertEqual(len(prov["exposure_min_by_segment"]), est.N_SEGMENTS)
        self.assertIn("betas", p)
        self.assertIn("frailty", p)

    def test_rel_error_matches_one_over_sqrt_deaths(self):
        prov = self.params["providers"]["colab"]
        for s in range(est.N_SEGMENTS):
            for c in est.CAUSES:
                d = prov["deaths_by_segment_cause"][s][c]
                rel = prov["rel_error_by_cause"][c][s]
                if d > 0:
                    self.assertAlmostEqual(rel, round(1.0 / math.sqrt(d), 6), places=6)
                else:
                    self.assertIsNone(rel)

    def test_zero_death_layer_upper_bound(self):
        prov = self.params["providers"]["colab"]
        # quota_reject 全程零死亡 → 每段上界 ≈ 3/暴露分钟
        for s in range(est.N_SEGMENTS):
            u = prov["zero_death_upper95_by_cause"]["quota_reject"][s]
            exp_min = prov["exposure_min_by_segment"][s]
            self.assertIsNotNone(u)
            self.assertAlmostEqual(u, round(3.0 / exp_min, 9), places=9)
            self.assertEqual(prov["hazard_by_cause"]["quota_reject"][s], 0.0)

    def test_version_diff(self):
        prev = self.params
        res = est.estimate_records(self.recs, prev=prev, fit_kw=FIT_KW)
        self.assertEqual(res.diff, [])  # 同输入重估 diff 为空
        fake_prev = {"providers": {"colab": {"hazard_by_cause": {"platform_cap": [1.0] * 9}}}}
        res2 = est.estimate_records(self.recs, prev=fake_prev, fit_kw=FIT_KW)
        self.assertTrue(res2.diff)


class EdgeCaseTest(unittest.TestCase):
    def test_empty_input_raises(self):
        with self.assertRaises(ValueError):
            est.estimate_records([])

    def test_all_censored_raises(self):
        rows = synth.generate_records(seed=7, n=50)
        for r in rows:
            r["first_dead_probe"] = None
            r["death_cause"] = ""
        recs = [est.parse_record(r) for r in rows]
        with self.assertRaises(ValueError):
            est.estimate_records(recs, fit_kw=FIT_KW)


if __name__ == "__main__":
    unittest.main()
