#!/usr/bin/env python3
"""调度设计 §4.1：预算优先级统一（L2FIX4 推导 × 分档上限）。

生效规则（``rotation.apply_budget_allocation``）：

* 有效启动上限 = min(L2FIX4 推导值, 分档 ``max_starts_24h``)；
  - 分档更小 → 听分档（手动优先）；
  - 推导更小 → 听推导（可持续兜底）；
  - 无分档配置 → 行为不变（starts 直接走推导）。
* 小时预算取分档值（手动配置优先于推导），既有裁决 2026-12-02 14:24 不破坏。

capacity 状态块新增每账号有效上限（starts/hours）与可持续 floor 估算；估算
低于 min_serving 时产出 ``sustainable_floor_low`` 告警，不自动改 floor。

全部离线：纯函数 + 假租约管理器 + 临时状态文件。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402
from test_rotation_dual_lease import (  # noqa: E402
    NOW,
    SIX_ACCOUNTS,
    FakeLeaseManager,
    account_dicts,
    lease_row,
)

MEAN = rot.FALLBACK_MEAN_LIFETIME_S


def tier_accounts(starts: int) -> dict:
    """给 6 个账号写显式分档 starts（backend/port 用不撞 DEFAULT_BACKENDS 的名字）。"""
    return {
        slug: {
            "backend": f"colab-t{i}",
            "port": 19100 + i,
            "budget": {"max_starts_24h": starts},
        }
        for i, slug in enumerate(SIX_ACCOUNTS)
    }


def alloc_for(n: int = 6, floor: int = 3, mean: float = MEAN) -> rot.BudgetAllocation:
    return rot.derive_budget_allocation(NOW, n, floor, mean)


class EffectiveStartsCapTest(unittest.TestCase):
    """min(推导, 分档) 的三种情形（需求 4 的三条用例）。"""

    def test_tier_smaller_than_derived_takes_tier(self):
        alloc = alloc_for()
        self.assertEqual(alloc.per_account_starts, 12)
        base = rot.Budget(max_hours_24h=8.0, max_hours_7d=40.0, max_starts_24h=8)
        eff = rot.apply_budget_allocation(base, alloc, starts_explicit=True)
        # 分档 8 < 推导 12 → 取分档 8（手动优先）。
        self.assertEqual(eff.max_starts_24h, 8)
        # 小时预算取分档值（手动优先于推导）。
        self.assertEqual(eff.max_hours_24h, 8.0)
        self.assertEqual(eff.max_hours_7d, 40.0)

    def test_derived_smaller_than_tier_takes_derived(self):
        alloc = alloc_for()
        self.assertEqual(alloc.per_account_starts, 12)
        base = rot.Budget(max_hours_24h=24.0, max_hours_7d=168.0, max_starts_24h=30)
        eff = rot.apply_budget_allocation(base, alloc, starts_explicit=True)
        # 推导 12 < 分档 30 → 取推导 12（可持续兜底，不被高配档位放大）。
        self.assertEqual(eff.max_starts_24h, 12)
        self.assertEqual(eff.max_hours_24h, 24.0)
        self.assertEqual(eff.max_hours_7d, 168.0)

    def test_no_tier_config_behaviour_unchanged(self):
        # 无分档配置（starts_explicit=False）→ starts 直接走推导，小时不变。
        alloc = alloc_for()
        base = rot.Budget(max_hours_24h=8.0, max_hours_7d=40.0, max_starts_24h=999)
        eff = rot.apply_budget_allocation(base, alloc, starts_explicit=False)
        self.assertEqual(eff.max_starts_24h, 12)
        self.assertEqual(eff.max_hours_24h, 8.0)
        self.assertEqual(eff.max_hours_7d, 40.0)

    def test_no_allocation_returns_base_unchanged(self):
        # 没有推导结果（如 N=0）→ 原样返回，分档/手写值不被动。
        base = rot.Budget(max_hours_24h=8.0, max_hours_7d=40.0, max_starts_24h=6)
        self.assertEqual(
            rot.apply_budget_allocation(base, None, starts_explicit=True), base
        )
        self.assertEqual(
            rot.apply_budget_allocation(base, None, starts_explicit=False), base
        )

    def test_helper_min_semantics(self):
        self.assertEqual(rot.effective_starts_cap(12, 8), 8)
        self.assertEqual(rot.effective_starts_cap(8, 15), 8)
        self.assertEqual(rot.effective_starts_cap(12, None), 12)
        self.assertEqual(rot.effective_starts_cap(12, 12), 12)


class SustainableFloorMathTest(unittest.TestCase):
    """可持续 floor = Σ有效 starts × 中位寿命h ÷ 24。"""

    def test_formula(self):
        # 6 账号 × 12 = 72 starts/天，寿命 1.4488h → 72×1.4488/24 = 4.346。
        value = rot.estimate_sustainable_floor([12] * 6, MEAN)
        self.assertAlmostEqual(value, 72 * (MEAN / 3600.0) / 24.0, places=6)
        self.assertAlmostEqual(value, 4.346, places=3)

    def test_tier_cap_reduces_sustainability(self):
        # 分档把每账号压到 8 → 48 starts/天 → 2.898 < floor 3（旧固定值的困境）。
        self.assertLess(
            rot.estimate_sustainable_floor([8] * 6, MEAN), 3.0
        )
        self.assertGreaterEqual(
            rot.estimate_sustainable_floor([12] * 6, MEAN), 4.0
        )

    def test_degenerate_inputs(self):
        self.assertEqual(rot.estimate_sustainable_floor([], MEAN), 0.0)
        # 负 starts 视作 0；寿命非法回退 fallback。
        self.assertEqual(rot.estimate_sustainable_floor([-5], 0.0),
                         rot.estimate_sustainable_floor([0], MEAN))


class _CtlFixture(unittest.TestCase):
    """控制器夹具：6 账号、临时配置/状态文件、可配置 budget。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.events_path = self.dir / "executor-events.jsonl"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        self.slugs = list(SIX_ACCOUNTS)
        self.accounts_cfg: dict = {}
        self.write_config()
        self.mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def write_config(self, *, min_serving: int = 0, **overrides) -> None:
        doc = {
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "pool": {"min_serving": min_serving},
            "accounts": self.accounts_cfg,
        }
        doc.update(overrides)
        self.config_path.write_text(json.dumps(doc))

    def controller(self) -> rc.RotationController:
        return rc.RotationController(
            self.mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.dir / "state" / "colab-proxy.json",
            proxy_status_path=self.dir / "state" / "colab-proxy-status.json",
            executor_events_path=self.events_path,
            account_map_path=self.account_map_path,
            accounts_provider=lambda: account_dicts(*self.slugs),
            now=lambda: NOW,
            reachability_provider=lambda host, port: True,
        )

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())


class CapacityStatusTest(_CtlFixture):
    """capacity 状态块：每账号有效上限 + 可持续 floor。"""

    def test_per_account_limits_and_sustainable_floor_written(self):
        self.write_config(budgets_enabled=True)  # 预算口径用例显式 opt-in
        ctl = self.controller()
        ctl.tick(NOW)
        cap = self.state()["capacity"]
        # 6 账号默认推导 12/账号；无分档 → 每账号有效 starts=12。
        limits = cap["per_account_limits"]
        self.assertEqual(set(limits), set(SIX_ACCOUNTS))
        self.assertTrue(all(lim["starts"] == 12 for lim in limits.values()))
        self.assertTrue(all(lim["hours_24h"] == 24.0 for lim in limits.values()))
        self.assertTrue(all(lim["hours_7d"] == 168.0 for lim in limits.values()))
        self.assertEqual(cap["effective_starts_total"], 72)
        self.assertEqual(cap["median_lifetime_source"], "fallback")
        self.assertEqual(cap["median_lifetime_s"], round(MEAN, 1))
        self.assertEqual(cap["sustainable_floor"], 4)
        self.assertAlmostEqual(cap["sustainable_floor_exact"], 4.346, places=3)
        self.assertEqual(cap["min_serving"], 3)

    def test_starts_cap_fields_are_labeled_and_separate_from_counts(self):
        """派生 cap 与观测计数不同名混用：canonical 名带 _cap，旧名标 deprecated。"""
        self.write_config(budgets_enabled=True)
        ctl = self.controller()
        ctl.tick(NOW)
        state = self.state()
        cap = state["capacity"]
        self.assertEqual(cap["starts_cap_per_account"], 12)
        self.assertEqual(cap["starts_cap_total_24h"], 72)
        # 旧名为 deprecated 别名（同数值），不再被当作“计数”。
        self.assertEqual(cap["starts_total_24h"], cap["starts_cap_total_24h"])
        self.assertIn("starts_used_total_24h", cap)
        self.assertIsInstance(cap["starts_used_total_24h"], int)
        sem = cap["field_semantics"]
        self.assertIn("cap", sem["starts_cap_total_24h"])
        self.assertIn("非计数", sem["starts_cap_total_24h"])
        self.assertIn("deprecated", sem["starts_total_24h"])
        alloc = state["budget_allocation"]
        self.assertEqual(alloc["total_starts_cap_24h"], 72)
        self.assertEqual(alloc["total_starts_cap_24h"], alloc["total_starts_24h"])
        self.assertIn("deprecated", alloc["field_semantics"]["total_starts_24h"])
        # last_plan 携带当刻池状态（reason 的派生依据）。
        self.assertIn("pool_state", state["last_plan"])

    def test_effective_total_respects_tier_cap(self):
        # 全部账号显式分档 starts=8（< 推导 12）→ 有效每账号 8，总量 48。
        self.accounts_cfg = tier_accounts(8)
        self.write_config(budgets_enabled=True)
        ctl = self.controller()
        ctl.tick(NOW)
        cap = self.state()["capacity"]
        self.assertTrue(
            all(lim["starts"] == 8 for lim in cap["per_account_limits"].values())
        )
        self.assertEqual(cap["effective_starts_total"], 48)
        self.assertEqual(cap["sustainable_floor"], 2)
        # 推导本身仍是 12；只是被分档压到 8。
        self.assertEqual(self.state()["budget_allocation"]["per_account_starts"], 12)
        self.assertEqual(
            self.state()["effective_starts_budget"],
            {slug: 8 for slug in SIX_ACCOUNTS},
        )


class SustainableFloorAlertTest(_CtlFixture):
    """可持续 floor < min_serving → sustainable_floor_low 告警；不改 floor。"""

    def test_alert_when_sustainable_below_min_serving(self):
        # 每账号分档 8 → 总量 48 → 可持续 2.898 < min_serving 3 → 告警。
        self.accounts_cfg = tier_accounts(8)
        self.write_config(min_serving=3, budgets_enabled=True)
        ctl = self.controller()
        ctl.tick(NOW)
        state = self.state()
        kinds = [a.get("kind") for a in state["alerts"]]
        self.assertIn("sustainable_floor_low", kinds)
        # floor 不被自动修改：min_serving 仍是 3。
        self.assertEqual(state["capacity"]["min_serving"], 3)
        self.assertEqual(state["capacity"]["sustainable_floor"], 2)

    def test_no_alert_when_sustainable_meets_floor(self):
        # 默认 12/账号 → 可持续 4.346 ≥ min_serving 3 → 不告警。
        self.write_config(min_serving=3)
        ctl = self.controller()
        ctl.tick(NOW)
        kinds = [a.get("kind") for a in self.state()["alerts"]]
        self.assertNotIn("sustainable_floor_low", kinds)


if __name__ == "__main__":
    unittest.main()
