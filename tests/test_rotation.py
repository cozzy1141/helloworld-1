#!/usr/bin/env python3
"""租约热轮转决策层的离线测试（无网络、无线程、无真实 runtime）。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation as rot  # noqa: E402

NOW = 1_000_000.0
HOUR = 3600.0


def generous(**kw) -> rot.Budget:
    kw.setdefault("max_hours_24h", 8.0)
    kw.setdefault("max_hours_7d", 40.0)
    return rot.Budget(**kw)


def acc(slug: str, backend: str, **kw) -> rot.AccountView:
    kw.setdefault("budget", generous())
    return rot.AccountView(slug=slug, backend=backend, **kw)


def lease(
    lid: str,
    account: str,
    name: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    **kw,
) -> rot.LeaseView:
    kw.setdefault("created", NOW - 10)
    kw.setdefault("started", NOW - 10)
    return rot.LeaseView(id=lid, account=account, name=name, status=status, role=role, **kw)


def cfg(**kw) -> rot.RotationConfig:
    kw.setdefault("enabled", True)
    return rot.RotationConfig(**kw)


class RotationPlanTest(unittest.TestCase):
    def test_default_config_is_disabled(self):
        p = rot.plan(
            NOW,
            rot.RotationConfig(),
            [acc("a", "colab-a")],
            [lease("L1", "a", "colab-a", expires_at=NOW + 60)],
        )
        self.assertEqual(p.actions, [])
        self.assertIn("disabled", p.reason)

    def test_disabled_does_nothing(self):
        p = rot.plan(
            NOW,
            cfg(enabled=False),
            [acc("a", "colab-a")],
            [lease("L1", "a", "colab-a", expires_at=NOW + 60)],
        )
        self.assertEqual(p.actions, [])
        self.assertIn("disabled", p.reason)

    def test_healthy_active_waits(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [lease("L1", "a", "colab-a", expires_at=NOW + 6 * HOUR)],
        )
        self.assertEqual(p.actions, [])
        self.assertIn("healthy", p.reason)

    def test_near_expiry_creates_warm_on_other_account(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [lease("L1", "a", "colab-a", expires_at=NOW + 600)],
        )
        self.assertEqual(len(p.actions), 1)
        a = p.actions[0]
        self.assertIsInstance(a, rot.CreateLease)
        self.assertEqual((a.account, a.backend, a.role), ("b", "colab-b", rot.ROLE_WARM))
        # generous budget：window 6h 全给，TTL = 6h（含 15m lead）
        self.assertAlmostEqual(a.ttl_s, 6 * HOUR)

    def test_default_budget_caps_ttl(self):
        # 默认 4h/24h：可服务 3h45m + 15m lead = 4h
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b", budget=rot.Budget())],
            [lease("L1", "a", "colab-a", expires_at=NOW + 600)],
        )
        a = p.actions[0]
        self.assertIsInstance(a, rot.CreateLease)
        self.assertAlmostEqual(a.ttl_s, 4 * HOUR)

    def test_does_not_pick_active_account(self):
        p = rot.plan(
            NOW, cfg(), [acc("a", "colab-a")], [lease("L1", "a", "colab-a", expires_at=NOW + 600)]
        )
        self.assertTrue(any(isinstance(a, rot.Alert) for a in p.actions))
        self.assertEqual(p.reason, "no successor account")

    def test_budget_exhausted_is_not_eligible(self):
        b = acc("b", "colab-b", usage=rot.Usage(hours_24h=3.5), budget=rot.Budget())
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), b],
            [lease("L1", "a", "colab-a", expires_at=NOW + 600)],
        )
        self.assertEqual(p.reason, "no successor account")
        row = next(r for r in p.candidates if r["slug"] == "b")
        self.assertFalse(row["ok"])
        self.assertIn("预算", row["reason"])

    def test_no_warm_no_account_near_expiry_emits_fallback_rescue(self):
        exhausted = acc(
            "b", "colab-b", usage=rot.Usage(hours_24h=3.5), budget=rot.Budget()
        )
        leases = [lease("L1", "a", "colab-a", expires_at=NOW + 3500)]
        p = rot.plan(
            NOW, cfg(lead_s=3600), [acc("a", "colab-a"), exhausted], leases
        )
        self.assertIsNone(p.warm)
        self.assertEqual(p.reason, "no successor account")
        rescues = [a for a in p.actions if isinstance(a, rot.FallbackRescue)]
        self.assertEqual([(a.lease_id, a.backend) for a in rescues], [("L1", "colab-a")])
        self.assertTrue(
            any(isinstance(a, rot.Alert) and a.kind == "no_successor" for a in p.actions)
        )
        self.assertFalse(any(isinstance(a, rot.StopLease) for a in p.actions))

        # 控制器状态里已抢救过：同一租约下一轮（30s 后）不再发动作。
        p2 = rot.plan(
            NOW + 30,
            cfg(lead_s=3600),
            [acc("a", "colab-a"), exhausted],
            leases,
            rescued_leases={"L1"},
        )
        self.assertFalse(any(isinstance(a, rot.FallbackRescue) for a in p2.actions))

    def test_fallback_threshold_follows_lead_s(self):
        # 阈值复用 lead_s：把它调小后同样的剩余寿命不再触发兜底。
        exhausted = acc(
            "b", "colab-b", usage=rot.Usage(hours_24h=3.5), budget=rot.Budget()
        )
        p = rot.plan(
            NOW,
            cfg(lead_s=600),
            [acc("a", "colab-a"), exhausted],
            [lease("L1", "a", "colab-a", expires_at=NOW + 3500)],
        )
        self.assertEqual(p.actions, [])
        self.assertIn("healthy", p.reason)

    def test_cooldown_and_min_interval(self):
        cooling = acc("b", "colab-b", cooldown_until=NOW + 100)
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), cooling],
            [lease("L1", "a", "colab-a", expires_at=NOW + 600)],
        )
        self.assertEqual(p.reason, "no successor account")

        recent = acc("b", "colab-b", last_used=NOW - 5)
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), recent],
            [lease("L1", "a", "colab-a", expires_at=NOW + 600)],
        )
        self.assertEqual(p.reason, "no successor account")

    def test_warm_starting_waits(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", expires_at=NOW + 600),
                lease("L2", "b", "colab-b", status=rot.STARTING, role=rot.ROLE_WARM),
            ],
        )
        self.assertEqual(p.actions, [])
        self.assertEqual(p.reason, "warm starting")

    def test_ready_warm_marks_active_draining(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", expires_at=NOW + 600),
                lease("L2", "b", "colab-b", role=rot.ROLE_WARM),
            ],
        )
        self.assertEqual(len(p.actions), 1)
        self.assertIsInstance(p.actions[0], rot.MarkDraining)
        self.assertEqual(p.actions[0].backend, "colab-a")

    def test_draining_waits_for_timeout(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease(
                    "L1",
                    "a",
                    "colab-a",
                    expires_at=NOW + 600,
                    draining=True,
                    draining_since=NOW - 10,
                ),
                lease("L2", "b", "colab-b", role=rot.ROLE_WARM),
            ],
        )
        self.assertEqual(p.actions, [])
        self.assertEqual(p.reason, "draining")

    def test_drain_complete_by_sessions_hands_off(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease(
                    "L1",
                    "a",
                    "colab-a",
                    expires_at=NOW + 600,
                    draining=True,
                    draining_since=NOW - 10,
                ),
                lease("L2", "b", "colab-b", role=rot.ROLE_WARM),
            ],
            active_sessions=0,
        )
        kinds = [type(a).__name__ for a in p.actions]
        self.assertEqual(kinds[:3], ["Promote", "StopLease", "ClearDraining"])
        self.assertEqual(p.actions[0].lease_id, "L2")
        self.assertEqual(p.actions[1].lease_id, "L1")

    def test_drain_complete_by_timeout_hands_off(self):
        p = rot.plan(
            NOW,
            cfg(drain_timeout_s=300),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease(
                    "L1",
                    "a",
                    "colab-a",
                    expires_at=NOW + 600,
                    draining=True,
                    draining_since=NOW - 301,
                ),
                lease("L2", "b", "colab-b", role=rot.ROLE_WARM),
            ],
        )
        kinds = [type(a).__name__ for a in p.actions]
        self.assertIn("Promote", kinds)
        self.assertIn("StopLease", kinds)

    def test_failed_successor_cancels_draining(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b"), acc("c", "colab-c")],
            [
                lease(
                    "L1",
                    "a",
                    "colab-a",
                    expires_at=NOW + 600,
                    draining=True,
                    draining_since=NOW - 10,
                ),
                lease("L2", "b", "colab-b", status=rot.FAILED, role=rot.ROLE_WARM),
            ],
        )
        kinds = [type(a).__name__ for a in p.actions]
        self.assertIn("ClearDraining", kinds)
        self.assertNotIn("StopLease", kinds)

    def test_active_lost_failover_to_ready_warm(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", status=rot.LOST, expires_at=NOW + 600),
                lease("L2", "b", "colab-b", role=rot.ROLE_WARM),
            ],
        )
        kinds = [type(a).__name__ for a in p.actions]
        self.assertIn("Alert", kinds)
        self.assertIn("Promote", kinds)

    def test_active_lost_without_warm_emergency_creates(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [lease("L1", "a", "colab-a", status=rot.LOST, expires_at=NOW + 600)],
        )
        creates = [a for a in p.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertEqual((creates[0].account, creates[0].role), ("b", rot.ROLE_ACTIVE))

    def test_stopped_lease_is_unassigned_after_grace(self):
        p = rot.plan(
            NOW,
            cfg(unassign_after_s=900),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", status=rot.STOPPED, finished=NOW - 901),
                lease("L2", "b", "colab-b", expires_at=NOW + 6 * HOUR),
            ],
        )
        self.assertTrue(any(isinstance(a, rot.UnassignLease) for a in p.actions))

        p2 = rot.plan(
            NOW,
            cfg(unassign_after_s=900),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", status=rot.STOPPED, finished=NOW - 100),
                lease("L2", "b", "colab-b", expires_at=NOW + 6 * HOUR),
            ],
        )
        self.assertFalse(any(isinstance(a, rot.UnassignLease) for a in p2.actions))

    def test_failed_warm_account_is_not_retried_as_successor(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", expires_at=NOW + 600),
                lease("L2", "b", "colab-b", status=rot.FAILED, role=rot.ROLE_WARM),
            ],
        )
        creates = [a for a in p.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(creates, [], "同一 tick 不能又在刚失败的账号上重试 warm")
        self.assertIn("no successor", p.reason)

    def test_failed_warm_account_is_not_retried_when_no_active(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [lease("L2", "b", "colab-b", status=rot.FAILED, role=rot.ROLE_WARM)],
        )
        creates = [a for a in p.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertEqual(creates[0].account, "a")

    def test_stopped_active_is_replaced_not_drained(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a")],
            [lease("L1", "a", "colab-a", status=rot.STOPPED, expires_at=NOW + 600)],
        )
        self.assertIsNone(p.active)
        creates = [a for a in p.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertEqual(creates[0].role, rot.ROLE_ACTIVE)
        self.assertFalse(any(isinstance(a, rot.MarkDraining) for a in p.actions))

    def test_unassign_skipped_when_account_has_new_live_lease(self):
        p = rot.plan(
            NOW,
            cfg(unassign_after_s=900),
            [acc("a", "colab-a")],
            [
                lease("L1", "a", "colab-a", status=rot.STOPPED, finished=NOW - 901),
                lease(
                    "L2", "a", "colab-a", status=rot.ACTIVE, created=NOW - 10, expires_at=NOW + 3600
                ),
            ],
        )
        self.assertFalse(
            any(isinstance(a, rot.UnassignLease) for a in p.actions),
            "新 lease 还在用这个账号时不能 unassign 旧 runtime",
        )

    def test_stopping_warm_is_not_counted_as_successor(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", expires_at=NOW + 600),
                lease("L2", "b", "colab-b", status=rot.STOPPING, role=rot.ROLE_WARM),
            ],
        )
        self.assertIsNone(p.warm)
        self.assertNotEqual(p.reason, "warm starting")

    def test_stuck_warm_emits_alert(self):
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                lease("L1", "a", "colab-a", expires_at=NOW + 6 * HOUR),
                lease(
                    "L2",
                    "b",
                    "colab-b",
                    status=rot.STARTING,
                    role=rot.ROLE_WARM,
                    created=NOW - 1000,
                    started=NOW - 1000,
                ),
            ],
        )
        self.assertTrue(
            any(isinstance(a, rot.Alert) and a.kind == "successor_stuck" for a in p.actions)
        )


class UsageLedgerTest(unittest.TestCase):
    def test_rolling_24h_and_7d(self):
        led = rot.UsageLedger()
        led.record_runtime(NOW - 7200, NOW - 3600)  # 1h，24h 内
        led.record_runtime(NOW - 25 * HOUR - 1800, NOW - 25 * HOUR)  # 0.5h，24h 外
        led.record_runtime(NOW - 8 * 86400, NOW - 8 * 86400 + 3600)  # 8 天前，应淘汰
        u = led.snapshot(NOW)
        self.assertAlmostEqual(u.hours_24h, 1.0, places=6)
        self.assertAlmostEqual(u.hours_7d, 1.5, places=6)

    def test_boundary_bucket_is_prorated(self):
        # 桶 [0, 3600) 记满 1h；24h 窗口从 1800 开始，只应计入一半。
        led = rot.UsageLedger({0: 3600.0})
        u = led.snapshot(86400 + 1800)
        self.assertAlmostEqual(u.hours_24h, 0.5, places=6)

    def test_starts_24h(self):
        led = rot.UsageLedger()
        led.record_start(NOW - 1000)
        led.record_start(NOW - 25 * HOUR)
        u = led.snapshot(NOW)
        self.assertEqual(u.starts_24h, 1)

    def test_to_dict_roundtrip(self):
        led = rot.UsageLedger()
        led.record_runtime(NOW - 3600, NOW)
        led.record_start(NOW)
        clone = rot.UsageLedger.from_dict(led.to_dict())
        self.assertEqual(clone.to_dict(), led.to_dict())


if __name__ == "__main__":
    unittest.main()
