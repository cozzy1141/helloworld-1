#!/usr/bin/env python3
"""SCHED-REGION-AWARE：按地区实际运行时长的调度偏好单测。

覆盖：endpoint 地区解析、美/非美决策分支、地区偏好不绕过预算/冷却/熔断，
以及“不因短命地区立即 unassign/重试”的预算-safe 行为。
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402

from test_rotation_controller import (  # noqa: E402
    NOW,
    FakeLeaseManager,
    account_dicts,
    lease_row,
    write_config,
)


class RegionParseTest(unittest.TestCase):
    def test_parse_endpoint_region_variants(self):
        cases = {
            "m-s-usc1c1-6i7k6v5tt08a": "usc",
            "m-s-use1d10-3kzgkp5lshc9": "use",
            "m-s-usw2x-abcdef": "usw",
            "m-s-euw4-abcdef": "euw4",
            "m-s-euw2-abcdef": "eu-other",
            "m-s-test": "test",
            "https://m-s-usc1c1-abcdef/path": "usc",
        }
        for endpoint, expected in cases.items():
            self.assertEqual(rot.parse_lease_region(endpoint), expected, endpoint)
        self.assertEqual(rot.parse_lease_region(None), "")
        self.assertEqual(rot.parse_lease_region(""), "")

    def test_region_classes_and_preference_order(self):
        self.assertEqual(rot.region_survival_class("use"), rot.REGION_CLASS_SHORT)
        self.assertEqual(rot.region_survival_class("usc"), rot.REGION_CLASS_SHORT)
        self.assertEqual(rot.region_survival_class("usw"), rot.REGION_CLASS_SHORT)
        self.assertEqual(rot.region_survival_class("euw4"), rot.REGION_CLASS_PREFERRED)
        self.assertEqual(rot.region_survival_class("eu-other"), rot.REGION_CLASS_LONG)
        self.assertEqual(rot.region_survival_class(""), rot.REGION_CLASS_UNKNOWN)
        self.assertLess(
            rot.region_preference_rank("euw4"), rot.region_preference_rank("eu-other")
        )
        self.assertLess(
            rot.region_preference_rank("eu-other"), rot.region_preference_rank("unknown")
        )
        self.assertLess(
            rot.region_preference_rank("unknown"), rot.region_preference_rank("usc")
        )
        # 直接传分类也应得到同一名次。
        self.assertEqual(
            rot.region_preference_rank(rot.REGION_CLASS_SHORT),
            rot.region_preference_rank("usc"),
        )


class RegionPickTest(unittest.TestCase):
    def setUp(self):
        import tempfile

        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        write_config(self.config_path)

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    @staticmethod
    def _acc(
        slug: str,
        *,
        region: str = "",
        tier: str = "",
        backoff_until: float = 0.0,
        short_claim_until: float = 0.0,
        exhausted: bool = False,
    ) -> rot.AccountView:
        return rot.AccountView(
            slug=slug,
            backend=f"colab-{slug}",
            cooldown_until=NOW - 1,
            last_used=NOW - 100,
            budget=rot.Budget(
                max_hours_24h=8.0, max_hours_7d=40.0, max_starts_24h=1
            ),
            usage=rot.Usage(starts_24h=1 if exhausted else 0),
            backoff_until=backoff_until,
            short_claim_backoff_until=short_claim_until,
            tier=tier,
            region=region,
            region_class=rot.region_survival_class(region),
        )

    def test_long_regions_win_but_us_stays_eligible(self):
        us = self._acc("us", region="usc")
        eu = self._acc("eu", region="euw4")
        unknown = self._acc("unknown")

        cfg = rot.RotationConfig()
        picked, _ = rot.pick_account(NOW, cfg, [us, eu, unknown], [])
        self.assertEqual(picked.slug, "eu", "euw4 应优先于未知/美国地区")

        picked, _ = rot.pick_account(NOW, cfg, [us, eu, unknown], [], exclude={"eu"})
        self.assertEqual(picked.slug, "unknown", "未知地区排在已知美国之前")

        picked, _ = rot.pick_account(
            NOW, cfg, [us, eu, unknown], [], exclude={"eu", "unknown"}
        )
        self.assertEqual(picked.slug, "us", "地区只是降权，不是资格排除")

    def test_region_rank_does_not_bypass_budget_tier_or_cooldown(self):
        cfg = rot.RotationConfig()
        eu = self._acc("eu", region="euw4", exhausted=True)
        us = self._acc("us", region="usc")
        picked, _ = rot.pick_account(NOW, cfg, [eu, us], [])
        self.assertEqual(picked.slug, "us", "预算耗尽的 euw4 不能靠地区偏好绕过预算")

        eu_t4 = self._acc("eu4", region="euw4", tier="T4")
        us_t1 = self._acc("us1", region="usc", tier="T1")
        picked, _ = rot.pick_account(NOW, cfg, [eu_t4, us_t1], [])
        self.assertEqual(picked.slug, "us1", "T4 门控先于地区偏好")

        eu_cooling = self._acc(
            "eu", region="euw4", short_claim_until=NOW + 1
        )
        picked, _ = rot.pick_account(NOW, cfg, [eu_cooling, us], [])
        self.assertEqual(picked.slug, "us", "退避中的 euw4 不能靠地区偏好绕过冷却")

        # 半开区间边界：截止时间恰好等于 now 时已放行。
        eu_boundary = self._acc("eu", region="euw4", short_claim_until=NOW)
        picked, _ = rot.pick_account(NOW, cfg, [eu_boundary, us], [])
        self.assertEqual(picked.slug, "eu")


class RegionControllerTest(unittest.TestCase):
    def setUp(self):
        import tempfile

        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        write_config(self.config_path)

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def _controller(self, mgr, **kw):
        kw.setdefault("accounts_provider", lambda: account_dicts("primary", "cozzy1141"))
        import rotation_controller as rc

        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            now=lambda: NOW,
            **kw,
        )

    def _state(self) -> dict:
        return json.loads(self.state_path.read_text())

    def test_lease_views_and_account_hints_read_endpoint(self):
        rows = [
            lease_row(
                "L-us",
                "primary",
                "colab-a",
                created=NOW - 3000,
                endpoint="m-s-usc1c1-abcdef",
            ),
            lease_row(
                "L-eu",
                "cozzy1141",
                "colab-b",
                created=NOW - 1000,
                endpoint="m-s-euw4-abcdef",
            ),
        ]
        ctl = self._controller(FakeLeaseManager(rows))
        views = ctl._lease_views(rows)
        self.assertEqual({v.id: v.region for v in views}, {"L-us": "usc", "L-eu": "euw4"})

        accounts, _ = ctl._account_views(NOW, None, rows)
        by_slug = {v.slug: v for v in accounts}
        self.assertEqual(by_slug["primary"].region, "usc")
        self.assertEqual(by_slug["cozzy1141"].region, "euw4")
        self.assertEqual(
            by_slug["primary"].region_class, rot.REGION_CLASS_SHORT
        )
        self.assertEqual(
            by_slug["cozzy1141"].region_class, rot.REGION_CLASS_PREFERRED
        )

        # 持久化观察（分配后立即写入）优先于租约快照。
        ctl._region_hints["primary"] = {
            "region": "euw4",
            "class": rot.REGION_CLASS_PREFERRED,
            "at": NOW,
            "lease_id": "L-new",
        }
        accounts, _ = ctl._account_views(NOW, None, rows)
        self.assertEqual(
            next(v for v in accounts if v.slug == "primary").region, "euw4"
        )

    def test_us_claim_is_downweighted_without_unassign_or_extra_create(self):
        class RegionManager(FakeLeaseManager):
            def create(self, account, *, name=None, role="active", ttl_s=None):
                rec = super().create(account, name=name, role=role, ttl_s=ttl_s)
                rec["endpoint"] = (
                    "m-s-usc1c1-abcdef" if account == "primary" else "m-s-euw4-abcdef"
                )
                return rec

        mgr = RegionManager()
        ctl = self._controller(mgr)
        ctl._last_plan = {"reason": "test"}
        accounts, _ = ctl._account_views(NOW, None, mgr.list())
        ctl._execute_one(
            rot.CreateLease("primary", "colab-a", 21600.0, rot.ROLE_POOL),
            rot.Plan(now=NOW),
            NOW,
            accounts=accounts,
            leases=ctl._lease_views(mgr.list()),
        )
        # 不因地区 unassign，也不立即换号重试：只有一次 create。
        self.assertEqual(
            [c for c in mgr.calls if c[0] == "create"],
            [("create", "primary", "colab-a", "pool", 21600.0)],
        )
        self.assertEqual([c for c in mgr.calls if c[0] == "stop"], [])
        self.assertTrue(
            any(a["kind"] == "region_short_lived_claim" for a in ctl._alerts),
            ctl._alerts,
        )
        self.assertEqual(ctl._region_hints["primary"]["region"], "usc")
        self.assertEqual(
            ctl._region_hints["primary"]["class"], rot.REGION_CLASS_SHORT
        )
        obs = ctl._last_plan["region_aware"][0]
        self.assertEqual((obs["region"], obs["class"], obs["rank"]), ("usc", "short", 3))
        # 保留的租约仍然是一次成功创建，不是被拒认领。
        self.assertEqual(ctl._creates_last_hour(NOW, mgr.list()), 1)
        self.assertEqual(ctl._rejected_claims_last_hour(NOW), 0)
        self.assertEqual(ctl._ledgers["primary"].snapshot(NOW).starts_24h, 1)

        # 非美/euw4 只更新偏好，不产生短命告警。
        alerts_before = len(ctl._alerts)
        accounts, _ = ctl._account_views(NOW, None, mgr.list())
        ctl._execute_one(
            rot.CreateLease("cozzy1141", "colab-b", 21600.0, rot.ROLE_POOL),
            rot.Plan(now=NOW),
            NOW,
            accounts=accounts,
            leases=ctl._lease_views(mgr.list()),
        )
        self.assertEqual(ctl._region_hints["cozzy1141"]["region"], "euw4")
        self.assertEqual(len(ctl._alerts), alerts_before)
        self.assertEqual(ctl._ledgers["cozzy1141"].snapshot(NOW).starts_24h, 1)

    def test_rejected_claim_budget_and_cooldown_boundaries(self):
        """被拒认领不占 creates；退避到点（== now）即放行。"""

        class ShortClaimManager(FakeLeaseManager):
            def create(self, account, *, name=None, role="active", ttl_s=None):
                rec = super().create(account, name=name, role=role, ttl_s=ttl_s)
                rec["endpoint"] = "m-s-use1d10-abcdef"
                return rec

        write_config(self.config_path, short_claim_backoff_s=60)
        mgr = ShortClaimManager()
        ctl = self._controller(mgr)
        ctl._last_plan = {"reason": "test"}
        accounts, _ = ctl._account_views(NOW, None, mgr.list())
        # 只给被拒账号一个候选，避免换号重试掩盖 creates/退避边界。
        primary_only = [a for a in accounts if a.slug == "primary"]
        rec = ctl._create_with_short_retry(
            rot.CreateLease("primary", "colab-a", 6227.0, rot.ROLE_POOL),
            NOW,
            accounts=primary_only,
            leases=ctl._lease_views(mgr.list()),
        )
        self.assertIsNone(rec, "短 TTL 认领应被拒")
        self.assertEqual(ctl._creates_last_hour(NOW, mgr.list()), 0)
        self.assertEqual(ctl._rejected_claims_last_hour(NOW), 1)
        self.assertEqual(ctl._region_hints["primary"]["region"], "use")
        self.assertEqual(ctl._short_claim_backoff["primary"]["until"], NOW + 60.0)

        for at, eligible in ((NOW + 59.0, False), (NOW + 60.0, True)):
            views, _ = ctl._account_views(at, None, mgr.list())
            picked, rows = rot.pick_account(at, ctl.config, views, [], exclude={"cozzy1141"})
            self.assertEqual(picked is not None, eligible, (at, rows))

    def test_region_hints_persist_in_state(self):
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "region_hints": {
                        "primary": {
                            "region": "usc",
                            "class": "short",
                            "at": NOW - 10,
                            "lease_id": "L-old",
                        }
                    },
                }
            )
        )
        ctl = self._controller(FakeLeaseManager())
        self.assertEqual(ctl._region_hints["primary"]["region"], "usc")
        # 持久化里的 class 不信任，按当前规则重算。
        self.assertEqual(
            ctl._region_hints["primary"]["class"], rot.REGION_CLASS_SHORT
        )
        snap = ctl.snapshot()
        self.assertIn("region_hints", snap)


if __name__ == "__main__":
    unittest.main()
