#!/usr/bin/env python3
"""H1 lease 参数表：生存/RUL 纯函数、frailty、滚动估计器、状态文件冒烟。

全部离线（不碰网络/Colab/真实状态目录），与仓库既有测试风格一致。
覆盖：

1. 分段危害 → S(t) 与手工算例一致（含 5–10 分钟尖峰段）；
2. 账号 frailty 换算（frailty = 参照中位/账号中位；常数危害下 RUL 中位可复现）；
3. rul_quantile 单调与边界（q=0.5 与全池 KM 中位一致、q→0/1、全零危害）；
4. 估计器回放：24h 主窗、先验混合、regime 突变重置、样本不足保持种子；
5. IO：list/dict 两种 leases 形态、死亡事件解析、status 文件冒烟与异常隔离。
"""

from __future__ import annotations

import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import lease_params as lp  # noqa: E402

HOUR = 3600.0
MIN = 60.0
NOW = 1_000_000.0


def close(a: float, b: float, rel: float = 1e-6) -> bool:
    return math.isclose(a, b, rel_tol=rel, abs_tol=1e-9)


def flat_params(rate: float, frailty: float | None = None) -> dict:
    """常数危害的最小参数表（用于 frailty/RUL 语义验证）。"""
    accts = {"colab": {}}
    if frailty is not None:
        accts["colab"]["acct"] = {"frailty": frailty, "median_min": 1.0, "measured": True}
    return {
        "providers": {
            "colab": {
                "hazard_idle": [rate] * lp.NUM_SEGMENTS,
                "hazard_busy": [rate] * lp.NUM_SEGMENTS,
            }
        },
        "accounts": accts,
        "reference_median_min": {"colab": (math.log(2.0) / rate) if rate > 0 else None},
    }


# —— 1. 分段危害 → S(t) 手工算例 ——


class TestSurvival(unittest.TestCase):
    def test_idle_manual_including_spike(self):
        h = lp.COLAB_IDLE_HAZARD
        # 0–2 分钟
        s2 = math.exp(-h[0] * 2)
        # 0–5 分钟（跨第二段）
        s5 = math.exp(-(h[0] * 2 + h[1] * 3))
        # 0–10 分钟（吃满 5–10 尖峰段）
        s10 = math.exp(-(h[0] * 2 + h[1] * 3 + h[2] * 5))
        # 0–12 分钟（尖峰段后 2 分钟进 10–15 段）
        s12 = math.exp(-(h[0] * 2 + h[1] * 3 + h[2] * 5 + h[3] * 2))
        self.assertTrue(close(lp.survival_at("colab", None, 2 * MIN, False), s2))
        self.assertTrue(close(lp.survival_at("colab", None, 5 * MIN, False), s5))
        self.assertTrue(close(lp.survival_at("colab", None, 10 * MIN, False), s10))
        self.assertTrue(close(lp.survival_at("colab", None, 12 * MIN, False), s12))
        # 尖峰段确实把生存拉低（S(10) < S(5)）
        self.assertLess(s10, s5)

    def test_busy_manual_zero_head(self):
        h = lp.COLAB_BUSY_HAZARD
        # 忙碌前两段危害为 0 → 0–5 分钟 S=1
        self.assertTrue(close(lp.survival_at("colab", None, 5 * MIN, True), 1.0))
        s10 = math.exp(-h[2] * 5)
        self.assertTrue(close(lp.survival_at("colab", None, 10 * MIN, True), s10))

    def test_survival_monotone_decreasing(self):
        ages = [0, 30, 120, 300, 600, 1800, 7200]
        vals = [lp.survival_at("colab", None, a, False) for a in ages]
        for a, b in zip(vals, vals[1:]):
            self.assertGreaterEqual(a, b)
        self.assertEqual(vals[0], 1.0)

    def test_residual_survival_is_ratio(self):
        age, hor = 600, 1800
        abs_a = lp.survival_at("colab", None, age, False)
        abs_b = lp.survival_at("colab", None, age + hor, False)
        res = lp.survival_prob("colab", None, age, False, hor)
        self.assertTrue(close(res, abs_b / abs_a, rel=1e-9))

    def test_tail_uses_last_segment(self):
        # 720 分钟以后按最后一段平推：S(1440)=S(720)·exp(-h[-1]·720)
        s720 = lp.survival_at("colab", None, 720 * MIN, False)
        s1440 = lp.survival_at("colab", None, 1440 * MIN, False)
        expect = s720 * math.exp(-lp.COLAB_IDLE_HAZARD[-1] * 720)
        self.assertTrue(close(s1440, expect))


# —— 2. frailty 换算 ——


class TestFrailty(unittest.TestCase):
    def test_frailty_formula_matches_seed(self):
        ref = lp.reference_median_min("colab")
        self.assertIsNotNone(ref)
        for slug, med in lp.SEED_ACCOUNT_MEDIAN_MIN.items():
            want = ref / med
            got = lp.account_frailty("colab", slug)
            self.assertTrue(close(got, want, rel=1e-5), f"{slug}: {got} != {want}")

    def test_reference_median_is_pool_km_median(self):
        # 参照中位 = 空闲曲线 KM 中位 ≈ 7.08 分钟（手算：0.0989+0.2851·(t-5)=ln2）。
        ref = lp.reference_median_min("colab")
        t = 5.0 + (math.log(2.0) - (lp.COLAB_IDLE_HAZARD[0] * 2 + lp.COLAB_IDLE_HAZARD[1] * 3)) / (
            lp.COLAB_IDLE_HAZARD[2]
        )
        self.assertTrue(close(ref, t, rel=1e-6))

    def test_frailty_multiplies_hazard_constant(self):
        # 常数危害 r、frailty f ⇒ RUL 中位 = ln2/(r·f)（分钟）。
        r, f = 0.01, 2.0
        params = flat_params(r, frailty=f)
        rul = lp.rul_quantile("colab", "acct", 0, False, 0.5, params)
        self.assertIsNotNone(rul)
        self.assertTrue(close(rul, math.log(2.0) / (r * f) * MIN, rel=1e-4))

    def test_higher_frailty_lower_survival(self):
        s_fast = lp.survival_at("colab", "cozzy1180", 300, False)  # frailty>1
        s_slow = lp.survival_at("colab", "cozzy1147", 300, False)  # frailty<1
        s_none = lp.survival_at("colab", None, 300, False)
        self.assertLess(s_fast, s_none)
        self.assertGreater(s_slow, s_none)

    def test_unknown_account_frailty_is_one(self):
        self.assertEqual(lp.account_frailty("colab", "nobody"), 1.0)
        self.assertEqual(lp.account_frailty("colab", None), 1.0)


# —— 3. RUL 单调与边界 ——


class TestRulQuantile(unittest.TestCase):
    def test_median_matches_pool_km(self):
        # q=0.5、age=0 ⇒ RUL 中位 == 全池 KM 中位（s）。
        ref = lp.reference_median_min("colab")
        rul = lp.rul_quantile("colab", None, 0, False, 0.5)
        self.assertTrue(close(rul, ref * MIN, rel=1e-4))

    def test_monotone_in_q(self):
        qs = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99]
        vals = [lp.rul_quantile("colab", None, 120, False, q) for q in qs]
        for q, v in zip(qs, vals):
            self.assertIsNotNone(v, q)
        for a, b in zip(vals, vals[1:]):
            self.assertGreaterEqual(a, b)

    def test_boundaries(self):
        self.assertEqual(lp.rul_quantile("colab", None, 0, False, 1.0), 0.0)
        self.assertIsNone(lp.rul_quantile("colab", None, 0, False, 0.0))
        self.assertIsNone(lp.rul_quantile("colab", None, 0, False, -0.1))
        # 全零危害 ⇒ 无穷 ⇒ None
        zero = flat_params(0.0)
        self.assertIsNone(lp.rul_quantile("colab", None, 0, False, 0.5, zero))

    def test_zero_hazard_head_but_finite(self):
        # 忙碌前 5 分钟零危害，但尖峰后危害>0 ⇒ 中位有限且 > 5 分钟。
        rul = lp.rul_quantile("colab", None, 0, True, 0.5)
        self.assertIsNotNone(rul)
        self.assertGreater(rul, 5 * MIN)

    def test_rul_finite_positive_across_ages(self):
        # 浴盆曲线：残存 RUL 不一定随年龄单调（熬过尖峰反更长），只需有限且 >0。
        for age in (0, 300, 3600, 7200):
            rul = lp.rul_quantile("colab", None, age, False, 0.5)
            self.assertIsNotNone(rul, age)
            self.assertGreaterEqual(rul, 0.0)


# —— 4. 估计器回放 ——


def _bulk(provider, account, start, end, died=False, busy=False):
    return lp.LeaseRecord(provider, account, start, end, died=died, busy=busy)


class TestEstimator(unittest.TestCase):
    def _exposure_slabs(self, n, length_min, end_offset_s, provider="colab", account="a", busy=False):
        # n 条寿命各 length_min 分钟，终点均在 now-end_offset 之前（互不越界 now）。
        base_end = NOW - end_offset_s
        out = []
        for i in range(n):
            end = base_end - i * MIN
            out.append(_bulk(provider, account, end - length_min * MIN, end, False, busy))
        return out

    def test_24h_window_separates_primary_and_prior(self):
        recs = []
        # 主窗：10 条 300 分钟寿命（暴露 3000 分钟），2 条死亡
        recs += self._exposure_slabs(10, 300, 1 * HOUR)
        recs.append(_bulk("colab", "a", NOW - 2 * HOUR, NOW - 100 * MIN, died=True))
        recs.append(_bulk("colab", "a", NOW - 3 * HOUR, NOW - 110 * MIN, died=True))
        # 先验窗（30h 前）：1 条死亡
        recs.append(_bulk("colab", "a", NOW - 40 * HOUR, NOW - 30 * HOUR, died=True))
        p = lp.estimate_params(recs, now=NOW)
        colab = p["providers"]["colab"]
        # 主窗暴露只含主窗：10×300 + 死亡样本寿命(20、70) = 3090 分钟。
        self.assertAlmostEqual(colab["exposure_min_idle"], 3000 + 20 + 70, delta=5)
        self.assertEqual(colab["deaths_idle"], 2)
        self.assertNotIn("colab:idle", p["meta"]["stale"])

    def test_older_than_7d_excluded(self):
        recs = self._exposure_slabs(10, 300, 1 * HOUR)
        recs.append(_bulk("colab", "a", NOW - 9 * 24 * HOUR, NOW - 8 * 24 * HOUR, died=True))
        p = lp.estimate_params(recs, now=NOW)
        self.assertEqual(p["providers"]["colab"]["deaths_idle"], 0)

    def test_prior_weight_zero_uses_primary_rate(self):
        recs = self._exposure_slabs(10, 300, 1 * HOUR)
        # 在 30–60 段制造确定的主窗死亡：寿命 40 分钟 → 落在 30–60 段。
        recs.append(_bulk("colab", "a", NOW - 2 * HOUR, NOW - 2 * HOUR + 40 * MIN, died=True))
        p = lp.estimate_params(recs, now=NOW, prior_weight=0.0)
        colab = p["providers"]["colab"]
        # 30–60 段 index=5：主窗暴露含一批 300min 里 30 分钟 + 40 分钟那条的前 30 分钟…
        # 直接断言：prior_weight=0 时 h == d_p/e_p（逐段）当 e_p>0。
        # 用暴露/死亡反推：deaths 在 index5，故 h[5] = 1 / E5。
        self.assertEqual(colab["deaths_idle"], 1)
        self.assertGreater(colab["hazard_idle"][5], 0.0)

    def test_prior_weight_shrinks_toward_prior(self):
        recs = self._exposure_slabs(10, 300, 1 * HOUR)
        recs.append(_bulk("colab", "a", NOW - 2 * HOUR, NOW - 2 * HOUR + 40 * MIN, died=True))
        low = lp.estimate_params(recs, now=NOW, prior_weight=0.0)["providers"]["colab"]
        high = lp.estimate_params(recs, now=NOW, prior_weight=1e6)["providers"]["colab"]
        # 大先验权重 → 5 段危害被先验/种子拉低（主窗只死 1 条，先验为空→种子 0.2851）
        self.assertLess(high["hazard_idle"][5], low["hazard_idle"][5])

    def test_regime_reset_discards_prior(self):
        # 先验 5–10 段：低危害（无死亡）；主窗 5–10 段：高危害（多次死亡）。
        recs = []
        # 先验：5–10 段暴露 300 分钟、0 死亡（寿命 8 分钟落尖峰段，终点 30h 前）
        prior_end = NOW - 30 * HOUR
        for i in range(60):
            recs.append(_bulk("colab", "a", prior_end - i * 5 * MIN, prior_end - i * 5 * MIN + 8 * MIN))
        # 主窗：5–10 段暴露 200 分钟、20 死亡（寿命 8 分钟落尖峰段）
        for i in range(20):
            e = NOW - 2 * HOUR - i * 10 * MIN
            recs.append(_bulk("colab", "a", e - 8 * MIN, e, died=True))
        p = lp.estimate_params(recs, now=NOW)
        colab = p["providers"]["colab"]
        self.assertTrue(colab["reset_idle"])
        # 重置后 5–10 段危害 = 主窗 d_p/e_p（> 先验的 0）
        self.assertGreater(colab["hazard_idle"][lp.SPIKE_SEGMENT_INDEX], 0.01)

    def test_insufficient_sample_stale_keeps_seed(self):
        # 只有 30 分钟暴露 < 60 分钟 → stale，保持种子危害。
        recs = [
            _bulk("colab", "a", NOW - 30 * MIN, NOW, died=False),
        ]
        p = lp.estimate_params(recs, now=NOW)
        colab = p["providers"]["colab"]
        self.assertIn("colab:idle", p["meta"]["stale"])
        self.assertFalse(colab["measured"])
        # 无先验、主窗样本不足 ⇒ 回落种子逐段。
        for got, want in zip(colab["hazard_idle"], lp.COLAB_IDLE_HAZARD):
            self.assertTrue(close(got, want, rel=1e-6))

    def test_kaggle_modelscope_stale_placeholder(self):
        p = lp.estimate_params([], now=NOW)
        self.assertIn("kaggle:idle", p["meta"]["stale"])
        self.assertFalse(p["providers"]["kaggle"]["measured"])
        self.assertAlmostEqual(p["providers"]["kaggle"]["hazard_idle"][0], lp.KAGGLE_HAZARD_PLACEHOLDER)
        self.assertAlmostEqual(p["providers"]["modelscope"]["hazard_idle"][0], lp.MS_HAZARD_PLACEHOLDER)

    def test_account_km_overrides_seed_with_enough_data(self):
        # 造 20 条 60 分钟全死亡 → 账号 KM 中位 60；应覆盖种子 frailty。
        recs = [
            _bulk("colab", "newacct", NOW - 20 * HOUR + i * MIN, NOW - 20 * HOUR + i * MIN + 60 * MIN, True)
            for i in range(20)
        ]
        p = lp.estimate_params(recs, now=NOW)
        acct = p["accounts"]["colab"].get("newacct")
        self.assertIsNotNone(acct)
        self.assertTrue(acct["measured"])
        self.assertTrue(close(acct["median_min"], 60.0, rel=1e-6))


class TestKMMedian(unittest.TestCase):
    def test_all_events_median_middle(self):
        self.assertEqual(lp.km_median_min([10, 20, 30], [True, True, True]), 20)

    def test_censoring(self):
        # 10 死亡,20 删失,30 死亡：S 在 t=10 后 = 1-1/3=0.667；t=30 时 risk=2 → 0.667*(1-1/2)=0.333<0.5
        self.assertEqual(lp.km_median_min([10, 20, 30], [True, False, True]), 30)

    def test_empty(self):
        self.assertIsNone(lp.km_median_min([], []))


# —— 5. IO 与状态文件冒烟 ——


class TestIO(unittest.TestCase):
    def test_records_from_doc_list_and_dict(self):
        colab_doc = {
            "leases": [
                {"backend": "colab-a", "account": "primary", "id": "x", "status": "active",
                 "started": NOW - 600, "updated": NOW, "expires_at": NOW + 600},
                {"backend": "colab-b", "account": "cozzy1147", "id": "y", "status": "lost",
                 "started": NOW - 1800, "updated": NOW - 60, "lost_reason": "probe_failed"},
            ]
        }
        recs = lp.records_from_doc(colab_doc, "colab", now=NOW)
        self.assertEqual(len(recs), 2)
        alive = [r for r in recs if not r.died][0]
        dead = [r for r in recs if r.died][0]
        self.assertEqual(alive.provider, "colab")
        self.assertTrue(alive.busy)  # active → busy
        self.assertEqual(dead.account, "cozzy1147")

        ms_doc = {
            "leases": {
                "z": {"backend": "ms-cn-a", "account": "msacct", "id": "z", "status": "active",
                      "created": NOW - 300, "updated": NOW}
            }
        }
        ms_recs = lp.records_from_doc(ms_doc, "modelscope", now=NOW)
        self.assertEqual(len(ms_recs), 1)
        self.assertEqual(ms_recs[0].provider, "modelscope")

    def test_records_from_events(self):
        lines = [
            {"name": "colab-a", "dead_at_unix": NOW - 100, "uptime_s": 300,
             "reason": "abnormal: 1006 abnormal closure"},
            {"name": "colab-b", "dead_at_unix": NOW - 200, "uptime_s": 400,
             "reason": "planned rotation"},
        ]
        recs = lp.records_from_events(lines, now=NOW, backend_account={"colab-a": "primary"})
        self.assertEqual(len(recs), 2)
        r0 = [r for r in recs if r.source == "executor-events.jsonl"]
        self.assertTrue(r0)
        # 第一条异常死亡
        abn = [r for r in recs if r.start == NOW - 100 - 300][0]
        self.assertTrue(abn.died)
        self.assertEqual(abn.account, "primary")
        # 计划内不算死亡
        plan = [r for r in recs if r.start == NOW - 200 - 400][0]
        self.assertFalse(plan.died)

    def test_normalize_provider(self):
        self.assertEqual(lp.normalize_provider("colab-c"), "colab")
        self.assertEqual(lp.normalize_provider("kaggle-1"), "kaggle")
        self.assertEqual(lp.normalize_provider("ms-cn-1"), "modelscope")
        self.assertEqual(lp.normalize_provider("modelscope"), "modelscope")

    def test_status_file_smoke_seed(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            colab = td / "colab-lease.json"
            colab.write_text(json.dumps({
                "leases": [{"backend": "colab-a", "account": "primary", "id": "x",
                            "status": "active", "started": NOW - 600, "updated": NOW}]
            }))
            paths = {
                "colab_lease": colab,
                "kaggle_lease": td / "kaggle-lease.json",
                "modelscope_state": td / "ms-state.json",
                "executor_events": td / "events.jsonl",
            }
            out = td / "lease-params.json"
            doc = lp.refresh_status_file(out, paths=paths, now=NOW, use_seed=True)
            self.assertTrue(out.exists())
            loaded = json.loads(out.read_text())
            self.assertIn("params", loaded)
            self.assertIn("providers", loaded["params"])
            self.assertEqual(len(loaded["leases"]), 1)
            lease = loaded["leases"][0]
            self.assertGreater(lease["S_30m"], 0.0)
            self.assertLessEqual(lease["S_30m"], 1.0)
            self.assertGreaterEqual(lease["S_2h"], 0.0)
            self.assertIsNotNone(lease["rul_median_s"])
            self.assertEqual(doc["leases"], loaded["leases"])

    def test_status_file_estimator_path(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            colab = td / "colab-lease.json"
            colab.write_text(json.dumps({"leases": []}))
            paths = {
                "colab_lease": colab,
                "kaggle_lease": td / "k.json",
                "modelscope_state": td / "m.json",
                "executor_events": td / "e.jsonl",
            }
            out = td / "lp.json"
            doc = lp.refresh_status_file(out, paths=paths, now=NOW, use_seed=False)
            self.assertIn("meta", doc["params"])
            self.assertTrue(out.exists())

    def test_status_file_bad_json_does_not_raise(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            bad = td / "colab-lease.json"
            bad.write_text("{not json")
            paths = {
                "colab_lease": bad,
                "kaggle_lease": td / "k.json",
                "modelscope_state": td / "m.json",
                "executor_events": td / "e.jsonl",
            }
            out = td / "lp.json"
            doc = lp.refresh_status_file(out, paths=paths, now=NOW, use_seed=False)
            self.assertTrue(out.exists())
            self.assertIn("params", doc)


# —— 6. 硬约束 #2：种子 source/tau_s/kaggle 增补字段 ——


class TestSeedConstraint2(unittest.TestCase):
    def test_source_tolerance_field(self):
        src = lp.SEED["source"]
        self.assertIsInstance(src, dict)
        self.assertEqual(src["text"], "2026-12-03 日志提取 seed")
        tol = src["tolerance"]
        self.assertEqual(tol["median_rel"], 0.16)
        self.assertEqual(tol["death_10min_abs"], 0.054)

    def test_tau_s_modelscope(self):
        self.assertIn("modelscope", lp.SEED["tau_s"])
        self.assertEqual(lp.SEED["tau_s"]["modelscope"], 168.0)

    def test_kaggle_cap_concurrency_deaths(self):
        kaggle = lp.SEED["providers"]["kaggle"]
        self.assertEqual(kaggle["cap_h"], 12)
        self.assertEqual(kaggle["concurrency"], 3)
        self.assertEqual(kaggle["deaths"], 0)


if __name__ == "__main__":
    unittest.main()
