#!/usr/bin/env python3
"""ROOTFIX-L2FIX3 回归：死亡快路径 / 跨账号补位 / 退避分层 / 告警聚合。

全部离线。前四组是 ``rotation.plan()`` 纯决策，后两组走控制器（假租约
管理器 + 临时状态文件），最后回放 L5R3 重建窗口。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402
from harness import rotation_replay as replay  # noqa: E402
from test_rotation_dual_lease import (  # noqa: E402
    NOW,
    DualLeaseFixture,
    FakeLeaseManager,
    lease_row,
)

SIX = (
    "primary",
    "cozzy1141",
    "cozzy1147",
    "cozzy1148",
    "cozzy1149",
    "cozzy1178",
)
BACKENDS = ("colab-a", "colab-b", "colab-c", "colab-d", "colab-e", "colab-f")


def cfg(**kw) -> rot.RotationConfig:
    base = dict(
        enabled=True,
        proactive_reclaim=True,
        lead_s=3600.0,
        window_s=21600.0,
        pool=rot.PoolConfig(min_serving=3),
    )
    base.update(kw)
    return rot.RotationConfig(**base)


def accounts(*, starts: int | None = None) -> list[rot.AccountView]:
    out = []
    for slug, backend in zip(SIX, BACKENDS):
        budget = rot.Budget(
            max_hours_24h=24.0,
            max_hours_7d=168.0,
            max_starts_24h=starts if starts is not None else 8,
        )
        out.append(rot.AccountView(slug=slug, backend=backend, budget=budget))
    return out


def lv(
    lid: str,
    account: str,
    backend: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    created: float | None = None,
    finished: float | None = None,
    death_confirmed: bool = False,
) -> rot.LeaseView:
    return rot.LeaseView(
        id=lid,
        account=account,
        name=backend,
        status=status,
        role=role,
        created=NOW - 1000 if created is None else created,
        started=created,
        expires_at=NOW + 21600,
        finished=finished,
        death_confirmed=death_confirmed,
    )


class DeathFastPathTest(unittest.TestCase):
    def test_confirmed_death_releases_runtime_without_wait(self):
        leases = [
            lv("L1", "primary", "colab-a"),
            lv(
                "L2",
                "cozzy1141",
                "colab-b",
                status=rot.LOST,
                role=rot.ROLE_WARM,
                created=NOW - 1000,
                finished=NOW - 5,
                death_confirmed=True,
            ),
        ]
        plan = rot.plan(NOW, cfg(), accounts(), leases, backend_load=None)
        unassigns = [a for a in plan.actions if isinstance(a, rot.UnassignLease)]
        self.assertEqual([a.lease_id for a in unassigns], ["L2"], "确认死亡必须当 tick 释放")

    def test_stopped_unknown_state_still_waits(self):
        leases = [
            lv("L1", "primary", "colab-a"),
            lv(
                "L2",
                "cozzy1141",
                "colab-b",
                status=rot.STOPPED,
                role=rot.ROLE_WARM,
                created=NOW - 1000,
                finished=NOW - 60,
                death_confirmed=False,
            ),
        ]
        plan = rot.plan(NOW, cfg(), accounts(), leases, backend_load=None)
        self.assertFalse(
            any(isinstance(a, rot.UnassignLease) for a in plan.actions),
            "状态不明（stopped）仍走 unassign_after_s",
        )

    def test_historical_lost_lease_is_not_released_on_startup(self):
        leases = [
            lv("L1", "primary", "colab-a"),
            lv(
                "L2",
                "cozzy1141",
                "colab-b",
                status=rot.LOST,
                role=rot.ROLE_WARM,
                created=NOW - 30000,
                finished=NOW - 25000,
                death_confirmed=True,
            ),
        ]
        plan = rot.plan(NOW, cfg(), accounts(), leases, backend_load=None)
        self.assertFalse(any(isinstance(a, rot.UnassignLease) for a in plan.actions))

    def test_death_and_successor_in_same_plan_on_another_account(self):
        leases = [
            lv("L1", "primary", "colab-a"),
            lv(
                "L2",
                "cozzy1141",
                "colab-b",
                status=rot.LOST,
                role=rot.ROLE_WARM,
                created=NOW - 1000,
                finished=NOW - 5,
                death_confirmed=True,
            ),
        ]
        plan = rot.plan(NOW, cfg(), accounts(), leases, backend_load=None)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertTrue(any(isinstance(a, rot.UnassignLease) for a in plan.actions))
        self.assertEqual(len(creates), 1)
        self.assertEqual(creates[0].role, rot.ROLE_WARM)
        self.assertNotEqual(creates[0].account, "cozzy1141", "补位必须换账号")


class CrossAccountTest(unittest.TestCase):
    def test_backoff_and_starts_pressure_skip_to_next_account(self):
        accs = accounts()
        accs[1] = rot.AccountView(
            slug="cozzy1141",
            backend="colab-b",
            budget=rot.Budget(max_hours_24h=24, max_hours_7d=168, max_starts_24h=8),
            backoff_until=NOW + 300,
            backoff_failures=2,
        )
        accs[2] = rot.AccountView(
            slug="cozzy1147",
            backend="colab-c",
            budget=rot.Budget(max_hours_24h=24, max_hours_7d=168, max_starts_24h=8),
            usage=rot.Usage(starts_24h=8),
        )
        leases = [lv("L1", "primary", "colab-a")]
        plan = rot.plan(NOW, cfg(), accs, leases, backend_load=None)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertNotIn(creates[0].account, {"primary", "cozzy1141", "cozzy1147"})

    def test_death_backoff_is_short_and_per_account(self):
        accs = accounts()
        accs[1] = rot.AccountView(
            slug="cozzy1141",
            backend="colab-b",
            budget=rot.Budget(max_hours_24h=24, max_hours_7d=168, max_starts_24h=8),
            death_backoff_until=NOW + 100,
        )
        leases = [lv("L1", "primary", "colab-a")]
        plan = rot.plan(NOW, cfg(), accs, leases, backend_load=None)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertNotEqual(creates[0].account, "cozzy1141")


class ParallelBringupTest(unittest.TestCase):
    def test_stuck_warm_gets_parallel_successor(self):
        leases = [
            lv("L1", "primary", "colab-a"),
            lv(
                "W1",
                "cozzy1141",
                "colab-b",
                status=rot.STARTING,
                role=rot.ROLE_WARM,
                created=NOW - 300,
            ),
        ]
        plan = rot.plan(NOW, cfg(), accounts(), leases, backend_load=None)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1, "卡住的 warm 不能锁死后继补位")
        self.assertNotEqual(creates[0].account, "cozzy1141")

    def test_fresh_warm_still_waits(self):
        leases = [
            lv("L1", "primary", "colab-a"),
            lv(
                "W1",
                "cozzy1141",
                "colab-b",
                status=rot.STARTING,
                role=rot.ROLE_WARM,
                created=NOW - 30,
            ),
        ]
        plan = rot.plan(NOW, cfg(), accounts(), leases, backend_load=None)
        self.assertEqual([a for a in plan.actions if isinstance(a, rot.CreateLease)], [])

    def test_parallel_cap_is_respected(self):
        leases = [
            lv("L1", "primary", "colab-a"),
            lv(
                "W1",
                "cozzy1141",
                "colab-b",
                status=rot.STARTING,
                role=rot.ROLE_WARM,
                created=NOW - 300,
            ),
            lv(
                "W2",
                "cozzy1147",
                "colab-c",
                status=rot.STARTING,
                role=rot.ROLE_WARM,
                created=NOW - 300,
            ),
        ]
        plan = rot.plan(
            NOW, cfg(max_parallel_bringups=2), accounts(), leases, backend_load=None
        )
        self.assertEqual([a for a in plan.actions if isinstance(a, rot.CreateLease)], [])


class BackoffLayeringTest(DualLeaseFixture):
    def test_long_lived_death_uses_death_backoff_not_bringup(self):
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row(
                    "L2",
                    "cozzy1141",
                    "colab-b",
                    status=rot.LOST,
                    role=rot.ROLE_WARM,
                    created=NOW - 5000,
                    finished=NOW - 5,
                ),
            ]
        )
        ctl = self.controller(mgr)
        ctl._update_bringup_backoff(NOW, ctl._lease_views(mgr.list()))
        self.assertEqual(ctl._backoff, {})
        self.assertIn("cozzy1141", ctl._death_backoff)
        self.assertAlmostEqual(
            ctl._death_backoff["cozzy1141"]["until"], NOW + rot.DEATH_BACKOFF_S
        )
        self.assertLessEqual(rot.DEATH_BACKOFF_S, 120.0)

    def test_short_lived_runtime_death_is_not_bringup_failure(self):
        """L5R3 的 colab-c：只活 312s，但它是 READY 后被回收，不能记 8 次/900s。"""
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row(
                    "L2",
                    "cozzy1141",
                    "colab-b",
                    status=rot.LOST,
                    role=rot.ROLE_WARM,
                    created=NOW - 312,
                    finished=NOW - 5,
                ),
            ]
        )
        ctl = self.controller(mgr)
        ctl._update_bringup_backoff(NOW, ctl._lease_views(mgr.list()))
        self.assertEqual(ctl._backoff, {})
        self.assertEqual(ctl._death_backoff["cozzy1141"]["lifetime_s"], 307.0)

    def test_short_lived_failure_uses_exponential_bringup_backoff(self):
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row(
                    "L2",
                    "cozzy1141",
                    "colab-b",
                    status=rot.FAILED,
                    role=rot.ROLE_WARM,
                    created=NOW - 60,
                    finished=NOW - 5,
                    started=None,
                ),
            ]
        )
        ctl = self.controller(mgr)
        ctl._update_bringup_backoff(NOW, ctl._lease_views(mgr.list()))
        self.assertEqual(ctl._death_backoff, {})
        self.assertEqual(ctl._backoff["cozzy1141"]["failures"], 1)
        self.assertAlmostEqual(ctl._backoff["cozzy1141"]["until"], NOW + 60.0)


class AlertIntegrityTest(DualLeaseFixture):
    def _clock_controller(self, mgr, clock):
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            executor_events_path=self.events_path,
            account_map_path=self.account_map_path,
            accounts_provider=lambda: [
                {"slug": s, "enabled": True, "last_used": None} for s in SIX
            ],
            reachability_provider=lambda host, port: True,
            now=lambda: clock[0],
        )

    def test_suppressed_alerts_are_aggregated_not_spammed(self):
        clock = [NOW]
        ctl = self._clock_controller(FakeLeaseManager(), clock)
        ctl._record_alert("successor_failed", "boom")
        with self.assertNoLogs("colab_lab.rotation", level="INFO"):
            for i in range(1, 6):
                clock[0] = NOW + i
                ctl._record_alert("successor_failed", f"boom-{i}")
        self.assertEqual(ctl._alert_suppressed["successor_failed"]["count"], 5)
        clock[0] = NOW + rc.ALERT_REPEAT_WINDOW_S + 1
        with self.assertLogs("colab_lab.rotation", level="INFO") as logs:
            ctl._record_alert("successor_failed", "boom-again")
        text = "\n".join(logs.output)
        self.assertIn("alert suppressed summary", text)
        self.assertIn("count=5", text)
        self.assertNotIn("alert suppressed kind=", text)
        self.assertEqual(ctl._alert_suppressed, {})

    def test_lost_lease_successor_failed_alerted_only_once_forever(self):
        """已 lost 租约的 successor_failed 只报一次：跨 900s 窗口/重启都不重报。"""
        clock = [NOW]
        ctl = self._clock_controller(FakeLeaseManager(), clock)
        ctl._record_alert(
            "successor_failed", "warm W-lost lost", lease_id="W-lost", status="lost"
        )
        self.assertEqual(len(ctl._alerts), 1)
        self.assertIn("successor_failed:W-lost", ctl._terminal_alerts)

        # 900s 限频窗口已过，但同一 lost 租约仍只保留首条（只累计抑制数）。
        clock[0] = NOW + rc.ALERT_REPEAT_WINDOW_S + 1
        with self.assertNoLogs("colab_lab.rotation", level="WARNING"):
            ctl._record_alert(
                "successor_failed", "warm W-lost lost", lease_id="W-lost", status="lost"
            )
        self.assertEqual(len(ctl._alerts), 1)
        self.assertEqual(ctl._alert_suppressed["successor_failed:W-lost"]["count"], 1)

        # 持久化后重启仍记得（lost 记录在存储里会留约 12h）。
        ctl._write_state(clock[0], rot.Plan(now=clock[0]), [], executed=False)
        ctl2 = self._clock_controller(FakeLeaseManager(), clock)
        self.assertIn("successor_failed:W-lost", ctl2._terminal_alerts)
        ctl2._record_alert(
            "successor_failed", "warm W-lost lost", lease_id="W-lost", status="lost"
        )
        self.assertEqual(len(ctl2._alerts), 1)

        # 另一条 lost 租约是不同根因，仍要给它首条告警。
        ctl2._record_alert(
            "successor_failed", "warm W-other lost", lease_id="W-other", status="lost"
        )
        self.assertEqual(len(ctl2._alerts), 2)

    def test_pool_promote_does_not_reset_successor_window(self):
        clock = [NOW]
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("P1", "cozzy1141", "colab-b", role=rot.ROLE_POOL),
                lease_row("W1", "cozzy1147", "colab-c", role=rot.ROLE_WARM),
            ]
        )
        ctl = self._clock_controller(mgr, clock)
        ctl._record_alert("successor_failed", "boom")
        before = {v.id: v for v in ctl._lease_views(mgr.list())}

        pool_plan = rot.Plan(now=NOW, actions=[rot.Promote("P1", "colab-b")])
        ctl._execute(pool_plan, NOW, before)
        self.assertIn("successor_failed", ctl._alert_repeat, "pool 接管不是 successor 修复")

        warm_plan = rot.Plan(now=NOW, actions=[rot.Promote("W1", "colab-c")])
        ctl._execute(warm_plan, NOW, before)
        self.assertNotIn("successor_failed", ctl._alert_repeat)

    def test_unrelated_clear_does_not_touch_successor_window(self):
        clock = [NOW]
        ctl = self._clock_controller(FakeLeaseManager(), clock)
        ctl._record_alert("successor_failed", "boom")
        ctl._record_alert("min_serving_unmet", "short")
        ctl._clear_alert_windows("min_serving_unmet")
        self.assertIn("successor_failed", ctl._alert_repeat)
        self.assertNotIn("min_serving_unmet", ctl._alert_repeat)

    def test_unreachable_window_is_per_backend(self):
        clock = [NOW]
        ctl = self._clock_controller(FakeLeaseManager(), clock)
        ctl._record_alert("lease_unreachable", "a down", backend="colab-a", port=19002)
        ctl._record_alert("lease_unreachable", "b down", backend="colab-b", port=19003)
        self.assertIn("lease_unreachable:colab-a", ctl._alert_repeat)
        self.assertIn("lease_unreachable:colab-b", ctl._alert_repeat)
        ctl._clear_alert_windows("lease_unreachable:colab-a")
        self.assertNotIn("lease_unreachable:colab-a", ctl._alert_repeat)
        self.assertIn("lease_unreachable:colab-b", ctl._alert_repeat)


class L5R3ReplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.result = replay.replay_l5r3()

    def test_reconstructed_window_matches_all_death_events(self):
        self.assertEqual(self.result.deaths_seen, 5)
        self.assertEqual(self.result.deaths_unmatched, 0)

    def test_successor_latency_is_bootstrap_bound_not_900s(self):
        self.assertTrue(self.result.successor_latencies_s)
        self.assertLessEqual(max(self.result.successor_latencies_s), 180.0)
        self.assertGreaterEqual(min(self.result.successor_latencies_s), 60.0)

    def test_projection_beats_baseline_but_stays_below_99(self):
        self.assertGreater(self.result.ratio, 0.80)
        self.assertLess(self.result.ratio, 0.99, "容量数学下 99% 不可达，回放不应假装")

    def test_capacity_math_says_eight_starts_is_short(self):
        math = replay.capacity_math(accounts=6, floor=3, starts_cap_per_account=8)
        self.assertGreater(math["required_starts_per_day"], 48.0)
        self.assertFalse(math["caps"][8]["feasible"])
        self.assertLess(math["caps"][8]["sustainable_floor"], 3.0)
        self.assertTrue(math["caps"][10]["feasible"])


if __name__ == "__main__":
    unittest.main()
