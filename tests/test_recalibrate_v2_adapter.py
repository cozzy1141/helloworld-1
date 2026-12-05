#!/usr/bin/env python3
"""SNT-4 消费侧键契约适配测试（h1-params-v2 归一化层 + 退化守卫）。

覆盖 3292 报告 seg5 的 5 项必需 + 1 项加固：
1. 双向量桥接（hazard_idle=hazard_total；hazard_busy=hazard_total·exp(β_busy)）；
2. frailty 位置（accounts[p][a]={frailty,measured}）且 SEED/v1 逐值不变；
3. provider 键归一 —— 无法归一必须报错，禁止静默默认落 colab；
4. tau 无基线必须显式标注（null + reason），不得渲染为 0 差异；
5. 退化守卫三触发条件（全零危害 / measured=false / n_leases==0）；
6. params_v3 内部子项 shadow_only 递归枚举无遗漏。

全部离线、无网络、无临时文件依赖（用内存 dict 走真实消费函数）。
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


#: 最小真实形状的 h1-params-v2 表（与 SNT-2 estimator 输出同构：
#: providers[p].hazard_total（无 idle/busy 拆分）+ betas + frailty[prov][acct]）。
def v2_table(**over) -> dict:
    tot = [0.004, 0.010, 0.030, 0.020, 0.008, 0.004, 0.002, 0.002, 0.003]
    doc = {
        "format": "h1-params-v2",
        "version": 2,
        "unit": "per_minute",
        "bucket_edges_min": list(lp.BUCKET_EDGES_MIN),
        "segment_lengths_min": list(lp.SEGMENT_LENGTHS_MIN),
        "providers": {
            "colab": {
                "hazard_total": list(tot),
                "hazard_by_cause": {"platform_cap": list(tot)},
                "n_leases": 480,
                "measured": True,
                "source": "snt2-estimator",
            },
            "kaggle": {
                "hazard_total": [0.002] * 9,
                "hazard_by_cause": {"platform_cap": [0.002] * 9},
                "n_leases": 120,
                "measured": True,
                "source": "snt2-estimator",
            },
        },
        "betas": {
            "colab": {"busy": 0.693147, "starts24": 0.02, "load": 0.30},
            "kaggle": {"busy": 0.0, "starts24": 0.0, "load": 0.0},
        },
        "frailty": {"colab": {"acct-0": 1.0688, "acct-1": 0.5}, "kaggle": {}},
    }
    doc.update(over)
    return doc


def sessions(**over) -> dict:
    doc = {
        "total_sessions": 200,
        "window_days": 1,
        "long_sessions": 40,
        "long_survived": 33,
        "effective_duration_quantiles_min": {"0.5": 18.0, "0.9": 44.0},
    }
    doc.update(over)
    return doc


def records(n: int = 40) -> list[dict]:
    """合成租约观测（走真实摄入后的形状：provider/account/duration_s/busy/died）。"""
    out = []
    for i in range(n):
        out.append({
            "provider": "colab",
            "account": "acct-0" if i % 2 == 0 else None,
            "duration_s": 60.0 + (i % 10) * 120.0,
            "busy": bool(i % 3),
            "died": i % 4 == 0,
            "queue_s": 30.0 + (i % 9) * 5.0,
        })
    return out


class DualVectorBridgeTest(unittest.TestCase):
    """清单 1：双向量桥接（hazard_idle=hazard_total；busy=hazard_total·exp(β_busy)）。"""

    def test_bridge_maps_total_to_idle_and_beta_to_busy_multiplier(self):
        v2 = v2_table()
        out = rc.adapt_v2_params(v2)
        colab = out["providers"]["colab"]
        self.assertEqual(colab["hazard_idle"], v2["providers"]["colab"]["hazard_total"])
        mult = math.exp(v2["betas"]["colab"]["busy"])
        for idle, busy in zip(colab["hazard_idle"], colab["hazard_busy"]):
            self.assertTrue(math.isclose(busy, idle * mult, rel_tol=1e-12))
        meta = out["normalization"]["providers"]["colab"]
        self.assertEqual(meta["busy_multiplier_source"], "exp(betas.busy)")
        self.assertTrue(out["normalization"]["applied"])
        # v2 原键保留（不改 SNT-2 契约：hazard_total 仍在，且未被删改）
        self.assertEqual(colab["hazard_total"], v2["providers"]["colab"]["hazard_total"])

    def test_busy_strictly_hazardier_when_beta_positive(self):
        out = rc.adapt_v2_params(v2_table())
        rec = {"provider": "colab", "account": None, "duration_s": 3600.0, "busy": True}
        idle = dict(rec, busy=False)
        self.assertGreater(rc.predicted_interruption(rec, out),
                           rc.predicted_interruption(idle, out))

    def test_missing_busy_beta_is_recorded_not_silent(self):
        v2 = v2_table()
        v2["betas"]["kaggle"].pop("busy")
        out = rc.adapt_v2_params(v2)
        meta = out["normalization"]["providers"]["kaggle"]
        self.assertEqual(meta["busy_multiplier"], 1.0)
        self.assertIn("missing_betas.busy", meta["busy_multiplier_source"])


class FrailtyPositionTest(unittest.TestCase):
    """清单 2：frailty 位置（accounts[p][a]={frailty,measured}）+ 旧路径不变。"""

    def test_frailty_moved_into_accounts_container(self):
        out = rc.adapt_v2_params(v2_table())
        self.assertEqual(out["accounts"]["colab"]["acct-0"],
                         {"frailty": 1.0688, "measured": True})
        self.assertEqual(out["normalization"]["frailty_moved"], 2)

    def test_account_frailty_changes_survival(self):
        out = rc.adapt_v2_params(v2_table())
        s_none = lp.survival_at("colab", None, 3600.0, busy=False, params=out)
        s_acct = lp.survival_at("colab", "acct-0", 3600.0, busy=False, params=out)
        self.assertNotEqual(s_none, s_acct)
        self.assertLess(s_acct, s_none)  # frailty>1 ⇒ 死得更快

    def test_seed_and_v1_shapes_untouched(self):
        """SEED/v1 向后兼容：归一化对旧形状是幂等的（只增 normalization 元数据）。"""
        out = rc.adapt_v2_params(lp.SEED)
        meta = out.pop("normalization")
        self.assertEqual(out, lp.SEED)
        self.assertFalse(meta["applied"])
        self.assertEqual(meta["frailty_moved"], 0)
        # 二次归一化仍不动（幂等）
        again = rc.adapt_v2_params(out)
        self.assertEqual(again.pop("normalization")["applied"], False)
        self.assertEqual(again, lp.SEED)


class ProviderKeyTest(unittest.TestCase):
    """清单 3：provider 键统一归一；无法归一必须报错（禁止默落 colab）。"""

    def test_aliases_normalize_to_canonical_keys(self):
        self.assertEqual(rc.normalize_provider_key("colab-gpu"), "colab")
        self.assertEqual(rc.normalize_provider_key("ms-cn"), "modelscope")
        self.assertEqual(rc.normalize_provider_key("Kaggle"), "kaggle")

    def test_unknown_key_raises_instead_of_defaulting_to_colab(self):
        for bad in ("l4-gpu", "unknown", ""):
            with self.assertRaises(rc.ProviderKeyError):
                rc.normalize_provider_key(bad)

    def test_adapter_renames_alias_provider_and_records_it(self):
        v2 = v2_table()
        v2["providers"]["colab-gpu"] = v2["providers"].pop("colab")
        v2["betas"]["colab-gpu"] = v2["betas"].pop("colab")
        v2["frailty"]["colab-gpu"] = v2["frailty"].pop("colab")
        out = rc.adapt_v2_params(v2)
        self.assertIn("colab", out["providers"])
        self.assertNotIn("colab-gpu", out["providers"])
        self.assertEqual(out["normalization"]["renamed"], {"colab-gpu": "colab"})
        self.assertIn("colab", out["accounts"])

    def test_adapter_raises_on_unmappable_provider_key(self):
        v2 = v2_table()
        v2["providers"]["l4-gpu"] = {"hazard_total": [0.001] * 9, "measured": True}
        with self.assertRaises(rc.ProviderKeyError):
            rc.adapt_v2_params(v2)

    def test_record_ingestion_is_strict_too(self):
        import json
        import tempfile
        rows = [{"backend": "l4-gpu", "account": "a", "started_at": 0.0,
                 "ended_at": 60.0, "status": "ok"}]
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as fh:
            fh.write("\n".join(json.dumps(r) for r in rows) + "\n")
            path = fh.name
        with self.assertRaises(rc.ProviderKeyError):
            rc.load_survival_jsonl(path)


class DegenerationGuardTest(unittest.TestCase):
    """清单 5：退化守卫三触发条件 + 禁止伪稳定输出。"""

    def test_guard_zero_hazard_vector(self):
        pdoc = {"hazard_idle": [0.0] * 9, "hazard_busy": [0.0] * 9,
                "measured": True, "n_leases": 100}
        g = rc.provider_guard("colab", pdoc)
        self.assertTrue(g["stale"])
        self.assertIn(rc.GUARD_ZERO_HAZARD, g["reasons"])

    def test_guard_unmeasured(self):
        pdoc = {"hazard_idle": [0.01] * 9, "hazard_busy": [0.02] * 9,
                "measured": False, "n_leases": 100}
        g = rc.provider_guard("colab", pdoc)
        self.assertTrue(g["stale"])
        self.assertIn(rc.GUARD_UNMEASURED, g["reasons"])
        self.assertNotIn(rc.GUARD_ZERO_HAZARD, g["reasons"])

    def test_guard_no_leases(self):
        pdoc = {"hazard_idle": [0.01] * 9, "hazard_busy": [0.02] * 9,
                "measured": True, "n_leases": 0}
        g = rc.provider_guard("colab", pdoc, n_records=0)
        self.assertTrue(g["stale"])
        self.assertIn(rc.GUARD_NO_LEASES, g["reasons"])

    def test_healthy_provider_not_stale(self):
        pdoc = {"hazard_idle": [0.01] * 9, "hazard_busy": [0.02] * 9,
                "measured": True, "n_leases": 100}
        g = rc.provider_guard("colab", pdoc)
        self.assertFalse(g["stale"])
        self.assertEqual(g["reasons"], [])
        self.assertTrue(g["shadow_only"])

    def test_degenerate_run_forbids_zero_pred_with_ratio_one_and_stale_false(self):
        """3292 观测到的退化形（pred≡0, ratio=1.0, stale=false）必须被禁掉。"""
        zero = v2_table(providers={"colab": {"hazard_total": [0.0] * 9,
                                            "measured": False, "n_leases": 0}},
                        betas={"colab": {"busy": 0.0}}, frailty={"colab": {}})
        params = rc.adapt_v2_params(zero)
        res = rc.run_recalibration(params, records(), sessions())
        phi = next(i for i in res["items"] if i["name"] == "phi_hazard_penalty")
        # 三条件不同时成立：ratio 不可信则必须 None + stale + reason
        self.assertIsNone(phi["ratio"])
        self.assertTrue(phi["stale"])
        self.assertTrue(phi["reason"])
        self.assertFalse(phi["ratio"] == 1.0 and phi["stale"] is False)
        self.assertTrue(res["guards"]["degraded"])
        self.assertIn("colab", res["guards"]["stale_providers"])
        v3p = res["params_v3"]["providers"]["colab"]
        self.assertTrue(v3p["stale"])
        self.assertIn(rc.GUARD_ZERO_HAZARD, v3p["stale_reasons"])

    def test_adapted_v2_is_not_degenerate(self):
        """清单 1+5 联调：真实 v2 形状过适配层后，预测与 Φ 必须均有真信号。"""
        params = rc.adapt_v2_params(v2_table())
        res = rc.run_recalibration(params, records(), sessions())
        preds = [rc.predicted_interruption(r, params) for r in records()]
        self.assertGreater(min(preds), 0.0)
        self.assertGreater(max(preds), min(preds))  # 非常数退化
        phi = next(i for i in res["items"] if i["name"] == "phi_hazard_penalty")
        self.assertFalse(phi["stale"])
        self.assertIsNotNone(phi["ratio"])
        self.assertGreater(phi["ratio"], 0.0)
        self.assertFalse(res["guards"]["degraded"])
        v3p = res["params_v3"]["providers"]["colab"]
        self.assertFalse(v3p["stale"])
        self.assertEqual(v3p["hazard_busy"][1],
                         params["providers"]["colab"]["hazard_busy"][1])


    def test_guard_missing_dual_vector(self):
        """原始 h1-params-v2（只有 hazard_total）也必须被标 stale。"""
        pdoc = {"hazard_total": [0.01] * 9, "measured": True, "n_leases": 100}
        g = rc.provider_guard("colab", pdoc)
        self.assertTrue(g["stale"])
        self.assertIn(rc.GUARD_NO_DUAL_VECTOR, g["reasons"])
        self.assertFalse(g["dual_vector_present"])

    def test_raw_v2_side_is_flagged_by_guard(self):
        """防御纵深：未适配的 v2 表直接入路径时，守卫 + Φ 守卫两层都要报。"""
        params = rc.adapt_v2_params(v2_table())  # 取一份归一化后的干净表作参照
        self.assertFalse(rc.provider_guard("colab", params["providers"]["colab"])["stale"])
        raw = v2_table()
        g = rc.provider_guard("colab", raw["providers"]["colab"])
        self.assertTrue(g["stale"])
        res = rc.run_recalibration(raw, records(), sessions())
        phi = next(i for i in res["items"] if i["name"] == "phi_hazard_penalty")
        self.assertTrue(phi["stale"])
        self.assertEqual(phi["reason"], rc.GUARD_ZERO_PRED)
        self.assertTrue(res["guards"]["degraded"])


class TauBaselineTest(unittest.TestCase):
    """清单 4：无 tau_s 基线必须显式标 no_baseline（null + reason），不得是 0 差异。"""

    def test_no_baseline_marked_null_with_reason(self):
        params = rc.adapt_v2_params(v2_table())
        self.assertNotIn("tau_s", params)
        tau = rc.tau_matrix(records(), params)
        for prov, row in tau["matrix"].items():
            self.assertFalse(row["baseline_present"])
            self.assertIsNone(row["diff_s"])
            self.assertEqual(row["diff_reason"], rc.GUARD_NO_TAU_BASELINE)
            self.assertTrue(row["stale"])
            self.assertNotEqual(row["diff_s"], 0)

    def test_baseline_present_yields_real_diff(self):
        params = rc.adapt_v2_params(v2_table(tau_s={"colab": 1.0}))
        tau = rc.tau_matrix(records(), params)
        row = tau["matrix"]["colab"]
        self.assertTrue(row["baseline_present"])
        self.assertIsNone(row["diff_reason"])
        self.assertAlmostEqual(row["diff_s"], row["young_daly_tau_s"] - 1.0, places=9)

    def test_markdown_renders_no_baseline_not_zero(self):
        params = rc.adapt_v2_params(v2_table())
        res = rc.run_recalibration(params, records(), sessions())
        md = rc.render_markdown(res)
        self.assertIn("无基线", md)
        self.assertIn(rc.GUARD_NO_TAU_BASELINE, md)


class ShadowOnlyEnumerationTest(unittest.TestCase):
    """清单 6（加固）：params_v3 内部子项 shadow_only 递归枚举无遗漏。"""

    @classmethod
    def setUpClass(cls):
        cls.params = rc.adapt_v2_params(v2_table())
        cls.res = rc.run_recalibration(cls.params, records(), sessions())
        cls.v3 = cls.res["params_v3"]
        cls.nodes, cls.paths = {}, set()
        cls._walk(cls.v3, "params_v3", cls.nodes)

    @classmethod
    def _walk(cls, node, path, out):
        cls.paths.add(path)
        if isinstance(node, dict):
            out[path] = node
            for key, val in node.items():
                cls._walk(val, f"{path}.{key}", out)

    def _is_meta(self, path: str) -> bool:
        return path == "params_v3.shadow_only_map" or path.startswith(
            "params_v3.shadow_only_map.")

    def test_no_dict_node_misses_shadow_only(self):
        marks = self.v3["shadow_only_map"]
        missing = [p for p, node in self.nodes.items()
                   if not self._is_meta(p) and node.get("shadow_only") is not True
                   and marks.get(p) is not True]
        self.assertEqual(missing, [])

    def test_map_keys_all_resolve_to_real_paths(self):
        for key in self.v3["shadow_only_map"]:
            self.assertIn(key, self.paths, f"shadow_only_map 悬空键: {key}")

    def test_scalar_areas_are_declared_by_map_not_by_new_keys(self):
        """dispatch/newsvendor 是纯标量区：只能逐子项进 map，不能添兄弟键。"""
        marks = self.v3["shadow_only_map"]
        declared = sorted(k for k in marks if self._in_scalar_area(k))
        expect = sorted(f"params_v3.{sec}.{key}"
                        for sec in rc.SHADOW_SCALAR_SECTIONS
                        for key in self.v3[sec])
        self.assertEqual(declared, expect)
        self.assertEqual(len(declared), 6)  # dispatch 3 + newsvendor 3

    def _in_scalar_area(self, path: str) -> bool:
        body = path[len("params_v3."):]
        return "." in body and body.split(".")[0] in rc.SHADOW_SCALAR_SECTIONS

    def test_enumeration_covers_every_dict_node_and_is_nontrivial(self):
        marks = self.v3["shadow_only_map"]
        inline = {p for p, node in self.nodes.items()
                  if not self._is_meta(p) and node.get("shadow_only") is True}
        containers = {p for p in marks if p in self.nodes}
        self.assertEqual(inline | containers, set(self.nodes) - {"params_v3.shadow_only_map"})
        self.assertFalse(inline & containers, "已内联标记的节点不得重复进 map")
        # 标记总数 = 全部 dict 节点（除 meta 本身）+ dispatch/newsvendor 的 6 个纯标量子项。
        # 具体数值随 provider/账号数增长（真实 SNT-2 表 5 provider ⇒ 22 项量级）。
        n_scalar = sum(len(self.v3[sec]) for sec in rc.SHADOW_SCALAR_SECTIONS)
        self.assertEqual(len(inline) + len(marks),
                         len(self.nodes) - 1 + n_scalar)
        self.assertGreaterEqual(len(inline) + len(marks), 19)

    def test_locked_containers_gain_no_new_sibling_keys(self):
        """键集被既有契约锁定的容器不得被塞新兄弟键（只能走 shadow_only_map）。"""
        self.assertNotIn("shadow_only", self.v3["providers"])
        self.assertNotIn("shadow_only", self.v3["frailty"])
        self.assertNotIn("shadow_only", self.v3["dispatch"])
        self.assertNotIn("shadow_only", self.v3["newsvendor"])
        self.assertNotIn("shadow_only", self.v3["frailty"]["colab"])
        self.assertEqual(set(self.v3["dispatch"]),
                         {"phi", "rul_guard_survival", "takeover_quantile"})
        self.assertEqual(set(self.v3["newsvendor"]),
                         {"critical_quantile", "base_load_min_per_session",
                          "base_load_min_per_day"})

    def test_providers_and_frailty_leaves_carry_marker(self):
        for prov, pdoc in self.v3["providers"].items():
            self.assertTrue(pdoc["shadow_only"], prov)
        for prov, accts in self.v3["frailty"].items():
            for acct, leaf in accts.items():
                self.assertTrue(leaf["shadow_only"], f"{prov}/{acct}")
                self.assertEqual(set(leaf), {"frailty", "measured", "shadow_only"})
        self.assertTrue(self.v3["baseline"]["shadow_only"])
        for prov, row in self.v3["tau_matrix_s"].items():
            self.assertTrue(row["shadow_only"], prov)


if __name__ == "__main__":
    unittest.main()