#!/usr/bin/env python3
"""2026-12-08 11:32 全拦截事故的确定性预算校准回归（离线，无网络）。

三层对账：plan candidate / 执行层 budget_exhausted_reason / usage_detail 桶快照。
修复前 mixed-tier 预算（24h=T2、7d=T4）让三层各按一个档位解释同一账号；
修复后档位归属归一，允许集合与任务书给出的解锁投影一致。
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "budget-calibration-20261209.json"
NOW = 1_767_000_000.0  # 任意固定 tick；判定只依赖用量/预算快照


def _load() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _tier_by_24h(data: dict, hours_24h: float) -> dict:
    for tier in data["tiers"]:
        if abs(float(tier["max_hours_24h"]) - float(hours_24h)) <= 1e-9:
            return tier
    raise AssertionError(f"fixture 未覆盖 24h 预算 {hours_24h}")


def _views(data: dict, *, reconcile: bool) -> list[rot.AccountView]:
    out: list[rot.AccountView] = []
    for row in data["accounts"]:
        budget = rot.Budget(
            max_hours_24h=float(row["budget_hours_24h"]),
            max_hours_7d=float(row["budget_hours_7d"]),
            max_starts_24h=int(row["budget_starts_24h"]),
        )
        if reconcile:
            budget, _ = rot.reconcile_tier_budget(budget)
        out.append(
            rot.AccountView(
                slug=row["slug"],
                backend=f"colab-{row['slug']}",
                usage=rot.Usage(
                    hours_24h=float(row["hours_24h"]),
                    hours_7d=float(row["hours_7d"]),
                    starts_24h=int(row["starts_24h"]),
                ),
                budget=budget,
            )
        )
    return out


def _decisions(
    data: dict, views: list[rot.AccountView]
) -> tuple[dict[str, str], dict[str, str], list[dict]]:
    cfg = rot.RotationConfig(
        lead_s=float(data["window"]["lead_s"]),
        window_s=float(data["window"]["create_window_s"]),
        min_window_s=float(data["window"]["min_window_s"]),
    )
    exec_set: dict[str, str] = {}
    for view in views:
        reason = rot.budget_exhausted_reason(view.usage, view.budget, cfg)
        exec_set[view.slug] = "allow" if reason is None else "block"
    _, rows = rot.pick_account(NOW, cfg, views, ())
    plan_set = {row["slug"]: ("allow" if row["ok"] else "block") for row in rows}
    return exec_set, plan_set, rows


class BudgetCalibration20261209Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.data = _load()

    def test_tier_reconciliation_from_24h_discriminator(self) -> None:
        """跨档拼接 24h=T2 / 7d=T4 归一到 T2 的 90h，不改 starts。"""
        for row in self.data["accounts"]:
            tier = _tier_by_24h(self.data, row["budget_hours_24h"])
            budget = rot.Budget(
                max_hours_24h=row["budget_hours_24h"],
                max_hours_7d=row["budget_hours_7d"],
                max_starts_24h=row["budget_starts_24h"],
            )
            normalized, reason = rot.reconcile_tier_budget(budget)
            self.assertEqual(normalized.max_hours_24h, tier["max_hours_24h"])
            self.assertEqual(normalized.max_hours_7d, tier["max_hours_7d"])
            self.assertEqual(normalized.max_starts_24h, budget.max_starts_24h)
            if row["budget_hours_7d"] != tier["max_hours_7d"]:
                self.assertIn("tier_mismatch:T", reason or "")
            else:
                self.assertIsNone(reason)

    def test_controller_applies_reconciliation_and_warns(self) -> None:
        """配置解析层（rotation.json per-account budget）走同一归一函数。"""
        warnings: list[str] = []
        budget = rc._as_budget(
            {"max_hours_24h": 16.0, "max_hours_7d": 30.0, "max_starts_24h": 22},
            warnings,
            "primary",
        )
        self.assertEqual(budget.max_hours_7d, 90.0)
        self.assertEqual(budget.max_hours_24h, 16.0)
        self.assertTrue(any("分档预算归属已归一" in w for w in warnings))

    def test_three_layers_agree_and_fixed_set_matches_projection(self) -> None:
        """plan / 执行 / 候选行预算三侧同集合；修复后不再全拦截。"""
        fixed_exec, fixed_plan, rows = _decisions(self.data, _views(self.data, reconcile=True))
        self.assertEqual(fixed_exec, fixed_plan, "plan 层与执行层拦截集合不对称")
        expected = {r["slug"]: r["expected_fixed"] for r in self.data["accounts"]}
        self.assertEqual(fixed_exec, expected)

        by_slug = {row["slug"]: row for row in rows}
        for row in self.data["accounts"]:
            candidate = by_slug[row["slug"]]
            tier = _tier_by_24h(self.data, row["budget_hours_24h"])
            self.assertEqual(candidate["budget_hours_7d"], tier["max_hours_7d"])
            self.assertEqual(candidate["budget_hours_24h"], tier["max_hours_24h"])
            self.assertEqual(candidate["budget_starts_24h"], row["budget_starts_24h"])

        base_exec, base_plan, _ = _decisions(self.data, _views(self.data, reconcile=False))
        self.assertEqual(base_exec, base_plan, "修复前两层也不应有口径分叉")
        expected_base = {r["slug"]: r["expected_baseline"] for r in self.data["accounts"]}
        self.assertEqual(base_exec, expected_base)

        fixed_allow = {k for k, v in fixed_exec.items() if v == "allow"}
        base_allow = {k for k, v in base_exec.items() if v == "allow"}
        symdiff = sorted(fixed_allow ^ base_allow)
        self.assertEqual(symdiff, ["cozzy1178"])
        print("CALIB-RC baseline_allow=", sorted(base_allow), flush=True)
        print("CALIB-RC fixed_allow=", sorted(fixed_allow), flush=True)
        print("CALIB-RC symdiff=", symdiff, flush=True)

    def test_primary_sample_explains_active_over_budget(self) -> None:
        """primary 24h 17.51h vs 16h、remain -1.52h：新创建被拦，已存在租约不撤销。"""
        sample = self.data["primary_sample"]
        self.assertLess(sample["remain_hours_24h"], 0)
        self.assertGreater(sample["hours_24h"], sample["budget_hours_24h"])
        fixed_exec, _, _ = _decisions(self.data, _views(self.data, reconcile=True))
        self.assertEqual(fixed_exec[sample["slug"]], "block")
        # budget_exhausted_reason 只约束新 CreateLease；活跃租约由 plan 的
        # active/promote 路径继续服务，不能用预算门反向撤销（证据：11:36 仍 active）。
        cfg = rot.RotationConfig(enabled=True)
        lease = rot.LeaseView(
            id="primary-live",
            account="primary",
            name="colab-primary",
            status=rot.ACTIVE,
            role=rot.ROLE_ACTIVE,
            created=NOW - 3600.0,
            expires_at=NOW + 7200.0,
        )
        plan = rot.plan(NOW, cfg, _views(self.data, reconcile=True), [lease])
        self.assertEqual(plan.active, lease)
        self.assertFalse(any(isinstance(a, rot.StopLease) for a in plan.actions))


if __name__ == "__main__":
    unittest.main(verbosity=2)
