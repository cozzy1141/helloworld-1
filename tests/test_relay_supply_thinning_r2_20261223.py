#!/usr/bin/env python3
"""R2 根因夹具：8/hr 创建限流压住补齐 min_serving 的补位时，发布态必须自洽。

根因机制（来自 thin3 报告欠账 #3）：
1. `_capacity_actions` 在 serviceable < min_serving 时会设置
   `stagger_bypass`，放行 warm/pool 补位；
2. 随后 `_apply_create_rate_limit` 在 creates_last_hour >= cap 时丢掉该
   warm/pool CreateLease，只改 `top_up_blocked=rate_limited`；
3. 旧实现不清理 `stagger_bypass` / `stagger_bypass_detail` / `stagger_wait_s`，
   last_plan.pool_state 同时呈现“已错峰放行”和“被限流丢掉”，巡检误判。

先失败夹具：修复前第 2 项断言失败（stagger_bypass 残留）。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation as rot  # noqa: E402

NOW = 1_000_000.0
HOUR = 3600.0


def acc(slug: str, backend: str) -> rot.AccountView:
    return rot.AccountView(
        slug=slug,
        backend=backend,
        budget=rot.Budget(max_hours_24h=8.0, max_hours_7d=40.0, max_starts_24h=10),
    )


def lease(lid: str, account: str, name: str, started: float) -> rot.LeaseView:
    return rot.LeaseView(
        id=lid,
        account=account,
        name=name,
        status=rot.ACTIVE,
        role=rot.ROLE_ACTIVE,
        created=started,
        started=started,
        expires_at=NOW + 6 * HOUR,
    )


def cfg() -> rot.RotationConfig:
    return rot.RotationConfig(
        enabled=True,
        lead_s=3600.0,
        window_s=6 * HOUR,
        stagger_s=1800.0,
        max_creates_per_hour=8,
    )


class RateLimitFloorPublishTest(unittest.TestCase):
    def test_rate_limit_drop_clears_stagger_bypass_fields(self):
        # 3 账号 → floor=2；仅 1 条 active，缺口 1；错峰等待剩 438s。
        # creates_last_hour=8 触发全局限流，本轮 warm 补位被丢掉。
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b"), acc("c", "colab-c")],
            [lease("L1", "a", "colab-a", started=NOW - 1362.0)],
            creates_last_hour=8,
        )
        self.assertEqual(
            [a for a in p.actions if isinstance(a, rot.CreateLease)], []
        )
        self.assertIn(
            "create_rate_limited",
            [a.kind for a in p.actions if isinstance(a, rot.Alert)],
        )
        ps = p.pool_state
        self.assertEqual(ps.get("top_up_blocked"), "rate_limited")
        self.assertEqual(ps.get("serviceable"), 1)
        self.assertEqual(ps.get("min_serving"), 2)
        self.assertEqual(ps.get("gap"), 1)
        # 关键断言：动作已被限流丢掉，不能再发布“错峰放行”残留字段。
        self.assertNotIn("stagger_bypass", ps)
        self.assertNotIn("stagger_bypass_detail", ps)
        self.assertNotIn("stagger_wait_s", ps)
        self.assertIn("未补位原因: rate limited", p.reason)
        self.assertNotIn("错峰放行", p.reason)

    def test_remaining_quota_still_publishes_stagger_bypass(self):
        # used=7、cap=8：仍放行 1 条补位，此时错峰放行字段应保留且在 reason 里。
        p = rot.plan(
            NOW,
            cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b"), acc("c", "colab-c")],
            [lease("L1", "a", "colab-a", started=NOW - 1362.0)],
            creates_last_hour=7,
        )
        creates = [a for a in p.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertEqual(creates[0].role, rot.ROLE_WARM)
        self.assertEqual(
            p.pool_state.get("stagger_bypass"), "below_min_serving"
        )
        self.assertIn("错峰放行", p.reason)


if __name__ == "__main__":
    unittest.main()
