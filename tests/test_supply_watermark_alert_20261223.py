#!/usr/bin/env python3
"""供给水位采样/变薄告警/补台闭环的离线回归测试（Lane 20261223）。

口径（与 bridge ``internal/bridgedb/supply_watermark.go`` 对齐）：

* 供给台数主口径是 relay 实际接受的 agent 行（``relay_agents``），不是
  provider ``active``，也不是租约数；
* relay-status 缺失/过期、group 没有 ``agents`` 字段、字段类型坏掉：
  一律是 **未知**（``None`` / ``relay_observed=False``），绝不折成 0；
* ``agents: []`` 且 group 指名了后端：这是“测到的 0”，与缺失不同；
* 未知样本既不打开也不关闭低水位告警（不能把“没观测到”当成“已恢复”）。

全部离线：临时 JSON + 内存状态，不碰网络、不碰真实 relay。
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import supply_policy as sp  # noqa: E402
import supply_watermark as swm  # noqa: E402

NOW = 1_790_000_000.0


def doc(*, updated: float | None = NOW, groups: list | None = None) -> dict:
    return {
        "version": 1,
        "updated": updated,
        "groups": [] if groups is None else groups,
    }


def sample(
    *,
    now: float = NOW,
    updated: float | None = NOW,
    groups: list | None = None,
    policy: swm.SupplyPolicy | None = None,
) -> swm.SupplyWatermark:
    return swm.sample_watermark(
        doc(updated=updated, groups=groups).get("groups"),
        now=now,
        updated=updated,
        policy=policy,
    )


class RelayAttributionTest(unittest.TestCase):
    def test_missing_agents_is_unknown_not_zero(self):
        s = sample(groups=[{"id": "1", "members": ["colab-a"], "backends": ["colab-a"]}])
        self.assertIsNone(s.relay_agents("colab"))
        self.assertFalse(s.relay_observed("colab"))
        self.assertEqual(s.unknown_groups, 1)
        self.assertTrue(any("agents" in e for e in s.errors))

    def test_empty_agent_rows_is_measured_zero(self):
        # 空列表是真实的“0 行”，不是缺字段：pool 被指名，因此是测到的 0。
        s = sample(groups=[{"id": "1", "agents": [], "members": ["colab-a"]}])
        self.assertEqual(s.relay_agents("colab"), 0)
        self.assertTrue(s.relay_observed("colab"))

    def test_real_agent_rows_are_counted_as_rows(self):
        rows = [
            {"backend": "colab-a", "name": "exec-1"},
            {"backend": "colab-b", "name": "exec-2"},
        ]
        s = sample(groups=[{"id": "1", "agents": rows, "members": ["colab-a", "colab-b"]}])
        self.assertEqual(s.relay_agents("colab"), 2)
        self.assertTrue(s.relay_observed("colab"))

    def test_agent_rows_without_group_names_still_attribute(self):
        rows = [{"backend": "colab-a"}, {"backend": "kaggle-x"}, {"backend": "colab-c"}]
        s = sample(groups=[{"id": "1", "agents": rows}])
        self.assertEqual(s.relay_agents("colab"), 2)
        self.assertEqual(s.relay_agents("kaggle"), 1)
        self.assertTrue(s.relay_observed("colab"))
        self.assertTrue(s.relay_observed("kaggle"))

    def test_int_agents_members_first_then_backend_weights(self):
        # members 只有 1 个，剩余 3 个按 backends 权重分配（colab 2 : kaggle 1）。
        s = sample(
            groups=[
                {
                    "id": "1",
                    "agents": 4,
                    "members": ["colab-a"],
                    "backends": ["colab-a", "colab-b", "kaggle-x"],
                }
            ]
        )
        # member 先占 1；剩 3 按权重 colab 2 : kaggle 1 → 2 / 1。
        self.assertEqual(s.relay_agents("colab"), 3)
        self.assertEqual(s.relay_agents("kaggle"), 1)

    def test_no_backends_remainder_goes_resident_not_colab(self):
        s = sample(groups=[{"id": "1", "agents": 4, "members": []}])
        # 未被指名：未知，不是 0。
        self.assertIsNone(s.relay_agents("colab"))
        self.assertEqual(s.relay_agents("resident"), 4)
        self.assertTrue(s.relay_observed("resident"))

    def test_malformed_agents_does_not_become_zero(self):
        s = sample(groups=[{"id": "1", "agents": "4", "members": ["colab-a"]}])
        self.assertIsNone(s.relay_agents("colab"))
        self.assertFalse(s.relay_observed("colab"))
        self.assertEqual(s.unknown_groups, 1)

    def test_multiple_groups_accumulate_and_unknown_is_counted(self):
        s = sample(
            groups=[
                {"id": "1", "agents": 1, "members": ["colab-a"]},
                {"id": "2", "agents": 2, "members": ["colab-b", "colab-c"]},
                {"id": "3", "members": ["colab-d"]},  # 缺 agents：未知
            ]
        )
        self.assertEqual(s.relay_agents("colab"), 3)
        self.assertTrue(s.relay_observed("colab"))
        self.assertEqual(s.unknown_groups, 1)


class FreshnessTest(unittest.TestCase):
    def test_stale_relay_is_not_observed_even_with_counts(self):
        s = sample(
            now=NOW,
            updated=NOW - 301,
            groups=[{"agents": 2, "members": ["colab-a", "colab-b"]}],
        )
        self.assertFalse(s.relay_fresh)
        self.assertEqual(s.relay_agents("colab"), 2)  # 旧值可见
        self.assertFalse(s.relay_observed("colab"))  # 但不作为测量值

    def test_missing_updated_is_not_observed(self):
        s = sample(now=NOW, updated=None, groups=[{"agents": 2, "members": ["colab-a"]}])
        self.assertFalse(s.relay_fresh)
        self.assertFalse(s.relay_observed("colab"))

    def test_pool_without_coverage_is_unknown_not_zero(self):
        s = sample(groups=[{"agents": 1, "members": ["kaggle-x"]}])
        self.assertEqual(s.relay_agents("kaggle"), 1)
        self.assertIsNone(s.relay_agents("colab"))
        self.assertFalse(s.relay_observed("colab"))


class ThinningAlertTest(unittest.TestCase):
    def _state(self) -> swm.WatermarkState:
        return swm.WatermarkState()

    def _obs(self, state: swm.WatermarkState, agents: int | None, at: float) -> list[swm.SupplyAlert]:
        if agents is None:
            s = swm.SupplyWatermark(
                observed_at=at,
                relay_fresh=False,
                pools={p: swm.PoolWatermark(p, None, False) for p in swm.POOLS},
            )
        else:
            s = swm.SupplyWatermark(
                observed_at=at,
                relay_fresh=True,
                pools={
                    p: swm.PoolWatermark(p, agents if p == "colab" else None, p == "colab")
                    for p in swm.POOLS
                },
            )
        return state.observe(s)

    def test_below_immediate_threshold_opens_at_once(self):
        state = self._state()
        out = self._obs(state, 1, NOW)
        self.assertIn("pool_agents_low:colab", {a.dedupe_key for a in out})
        self.assertIn("pool_agents_low:colab", state.open_alerts)

    def test_below_low_threshold_needs_sustained_window(self):
        state = self._state()
        self.assertEqual(self._obs(state, 2, NOW), [])
        self.assertEqual(self._obs(state, 2, NOW + 599), [])
        out = self._obs(state, 2, NOW + 600)
        self.assertIn("pool_agents_low:colab", {a.dedupe_key for a in out})

    def test_missing_does_not_open_or_close(self):
        state = self._state()
        self._obs(state, 1, NOW)
        self.assertIn("pool_agents_low:colab", state.open_alerts)
        # 未知：既不重复打开，也不当作恢复关闭。
        self.assertEqual(self._obs(state, None, NOW + 60), [])
        self.assertIn("pool_agents_low:colab", state.open_alerts)
        # 真正恢复到 4 才关闭。
        out = self._obs(state, 4, NOW + 120)
        self.assertIn("pool_agents_low:colab", {a.dedupe_key for a in out})
        self.assertNotIn("pool_agents_low:colab", state.open_alerts)

    def test_sustained_missing_opens_unobserved_alert(self):
        state = self._state()
        self.assertEqual(self._obs(state, None, NOW), [])
        self.assertEqual(self._obs(state, None, NOW + 450), [])
        out = self._obs(state, None, NOW + 900)
        self.assertIn("relay_unobserved:supply", {a.dedupe_key for a in out})
        # 恢复观测后关闭。
        out = self._obs(state, 4, NOW + 1200)
        self.assertIn("relay_unobserved:supply", {a.dedupe_key for a in out})
        self.assertNotIn("relay_unobserved:supply", state.open_alerts)

    def test_gap_beyond_max_gap_restarts_streak(self):
        state = self._state()
        self._obs(state, 2, NOW)
        # 1h 后仍是 2：中间没有样本，不能把连续窗口算成 1h。
        self.assertEqual(self._obs(state, 2, NOW + 3600), [])
        # 从 3600 重新起算，600s 后才打开。
        out = self._obs(state, 2, NOW + 4200)
        self.assertIn("pool_agents_low:colab", {a.dedupe_key for a in out})

    def test_state_roundtrip_keeps_samples_and_open_alerts(self):
        state = self._state()
        self._obs(state, 1, NOW)
        raw = json.loads(json.dumps(state.to_dict()))
        restored = swm.WatermarkState.from_dict(raw)
        self.assertEqual(restored.latest.relay_agents("colab"), 1)
        self.assertIn("pool_agents_low:colab", restored.open_alerts)


class ReplenishClosureTest(unittest.TestCase):
    def _state(self) -> sp.SupplyState:
        return sp.SupplyState()

    def _plan(self, watermark: swm.SupplyWatermark, *, floor: int, lease_serviceable: int):
        return swm.replenish_from_watermark(
            NOW,
            self._state(),
            watermark,
            floor=floor,
            lease_serviceable=lease_serviceable,
            colab_accounts=4,
            lease_hours=1.0,
        )

    def test_missing_relay_falls_back_to_leases_not_zero(self):
        s = swm.SupplyWatermark(
            observed_at=NOW,
            relay_fresh=False,
            pools={p: swm.PoolWatermark(p, None, False) for p in swm.POOLS},
        )
        wi, plan = self._plan(s, floor=3, lease_serviceable=2)
        self.assertFalse(wi.relay_observed)
        self.assertTrue(wi.fallback_used)
        self.assertEqual(wi.inventory.serviceable, 2)
        colab = [row for row in plan if row.get("source") == "colab"]
        self.assertEqual(colab[0]["count"], 1, "缺 relay 时只能按租约 2 补 1，不能按 0 补 3")

    def test_thin_relay_rows_drive_replenish(self):
        s = swm.SupplyWatermark(
            observed_at=NOW,
            relay_fresh=True,
            pools={
                p: swm.PoolWatermark(p, 1 if p == "colab" else None, p == "colab")
                for p in swm.POOLS
            },
        )
        wi, plan = self._plan(s, floor=3, lease_serviceable=3)
        self.assertTrue(wi.relay_observed)
        self.assertFalse(wi.fallback_used)
        self.assertEqual(wi.inventory.serviceable, 1)
        colab = [row for row in plan if row.get("source") == "colab"]
        self.assertEqual(colab[0]["count"], 2, "relay 实测 1 台时应补 2 台，而不是看租约 3 台不动")

    def test_healthy_relay_needs_no_replenish(self):
        s = swm.SupplyWatermark(
            observed_at=NOW,
            relay_fresh=True,
            pools={
                p: swm.PoolWatermark(p, 4 if p == "colab" else None, p == "colab")
                for p in swm.POOLS
            },
        )
        _, plan = self._plan(s, floor=3, lease_serviceable=1)
        self.assertEqual([row for row in plan if row.get("source") == "colab"], [])


if __name__ == "__main__":
    unittest.main()
