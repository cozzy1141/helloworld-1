#!/usr/bin/env python3
"""ROOTFIX-L2FIX4 回归：starts 预算按账号数动态调配。

用户 2026-12-02 14:24 的裁决：不拍固定数字，starts 预算按**实际账号数**
动态调配，账号增减时自动重算。

公式（``rotation.derive_starts_budget``）：

    每账号每日 starts = clamp(ceil(floor×24÷均值寿命h×安全系数÷N), 8, 20)

* N = 实际账号数（手动映射 + 自动映射都算）；
* floor = 生效的 min_serving（N≤3 → 2，N≥4 → ceil(N/2)，上限 N-1）；
* 均值寿命 = executor-events / 状态历史 24h 滚动实测，不足回退 5215.6s；
* 安全系数默认 1.45（= L2FIX3「≥12 留 buffer」），N=6 时推导出 12。

全部离线：纯函数 + 假租约管理器 + 临时状态文件，不碰网络/真实租约。
"""

from __future__ import annotations

import json
import logging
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
from harness import rotation_replay as replay  # noqa: E402
from test_rotation_dual_lease import (  # noqa: E402
    NOW,
    SIX_ACCOUNTS,
    FakeLeaseManager,
    account_dicts,
    lease_row,
)

MEAN = rot.FALLBACK_MEAN_LIFETIME_S


def budget_at(n: int, *, floor: int | None = None, mean: float = MEAN, safety: float = 1.45) -> int:
    fl = rot.starts_budget_floor(n) if floor is None else floor
    return rot.derive_starts_budget(n, fl, mean, safety_factor=safety)


class DerivationMathTest(unittest.TestCase):
    """推导数学：公式、clamp 边界、N=4/6/8 对照、量化容限。"""

    def test_n6_floor3_is_12(self):
        # 用户裁决的口径：6 账号、floor=3、寿命 5215.6s → 12/账号/天。
        self.assertEqual(budget_at(6), 12)
        raw = 3 * 24 / (MEAN / 3600.0) * 1.45 / 6
        self.assertAlmostEqual(raw, 12.0101, places=3)
        # 旧固定值 8 只够 2.898 条常驻；12 能养 4.35 条。
        self.assertGreater(12 * 6 * (MEAN / 3600.0) / 24.0, 4.0)

    def test_n4_n6_n8_table(self):
        # floor 随 N 涨（ceil(N/2)），每账号额度因此稳定在 12 附近；
        # 总量随账号数线性放大（这正是“按账号数调配”的含义）。
        table = {n: budget_at(n) for n in (4, 6, 8)}
        self.assertEqual(table, {4: 12, 6: 12, 8: 12})
        self.assertEqual(
            {n: table[n] * n for n in table}, {4: 48, 6: 72, 8: 96}
        )
        # 奇数 N 的 floor/N 更高 → 每账号额度更高（5→15，7→14）。
        self.assertEqual(budget_at(5), 15)
        self.assertEqual(budget_at(7), 14)

    def test_floor_derivation_matches_min_serving(self):
        self.assertEqual(rot.starts_budget_floor(0), 0)
        self.assertEqual(rot.starts_budget_floor(1), 1)
        self.assertEqual(rot.starts_budget_floor(2), 1)
        self.assertEqual(rot.starts_budget_floor(3), 2)
        self.assertEqual(rot.starts_budget_floor(4), 2)
        self.assertEqual(rot.starts_budget_floor(6), 3)
        self.assertEqual(rot.starts_budget_floor(8), 4)
        # 显式 min_serving 覆盖（仍受 N-1 上限约束）。
        self.assertEqual(rot.starts_budget_floor(6, 4), 4)
        self.assertEqual(rot.starts_budget_floor(6, 9), 5)
        self.assertEqual(budget_at(6, floor=4), 16)
        self.assertEqual(budget_at(6, floor=5), 20)

    def test_clamp_lower_bound(self):
        # 寿命极长 → 需求趋于 0，但下限 8 兜住（任何号都还能拉起后继）。
        self.assertEqual(budget_at(6, mean=10**7), rot.STARTS_BUDGET_MIN)
        self.assertEqual(budget_at(20, mean=10**7), 8)

    def test_clamp_upper_bound(self):
        # 寿命极短（被频繁回收）→ 需求爆炸，但封顶 20（L2FIX3 的突发上界）。
        self.assertEqual(budget_at(6, mean=600.0), rot.STARTS_BUDGET_MAX)
        self.assertEqual(budget_at(1, mean=MEAN), 20)  # N=1: 24.02 → clamp 20

    def test_safety_factor_scales(self):
        no_buffer = budget_at(6, safety=1.0)
        self.assertEqual(no_buffer, 9)  # 8.28 → ceil 9
        self.assertEqual(budget_at(6, safety=1.8), 15)
        # 非法安全系数（0/NaN）按 1.0 处理，不产生 0 预算。
        self.assertEqual(rot.derive_starts_budget(6, 3, MEAN, safety_factor=0.0), 9)
        self.assertEqual(
            rot.derive_starts_budget(6, 3, MEAN, safety_factor=float("nan")), 9
        )

    def test_quantization_epsilon_avoids_overflow(self):
        # 12.0101 是 1.4488h 均值下的真值，不应“向上取整”吃掉 13。
        raw = 3 * 24 / (MEAN / 3600.0) * 1.45 / 6
        self.assertGreater(raw, 12.0)
        self.assertEqual(budget_at(6), 12)
        # 余量真的大于噪声（≥0.05）时仍然向上取整：raw≈12.2 → 13。
        mean = 3 * 24 * 1.45 / 6 / 12.2 * 3600.0
        raw2 = 3 * 24 / (mean / 3600.0) * 1.45 / 6
        self.assertAlmostEqual(raw2, 12.2, places=2)
        self.assertEqual(budget_at(6, mean=mean), 13)

    def test_fallback_mean_when_history_missing(self):
        for bad in (0.0, -1.0, float("nan"), float("inf")):
            self.assertEqual(
                rot.derive_starts_budget(6, 3, bad),
                budget_at(6),
                f"寿命参数 {bad!r} 应回退 {MEAN}s",
            )

    def test_lifetime_drift_threshold(self):
        self.assertFalse(rot.lifetime_drifted(MEAN, MEAN * 1.19))
        self.assertTrue(rot.lifetime_drifted(MEAN, MEAN * 1.21))
        self.assertTrue(rot.lifetime_drifted(MEAN, MEAN * 0.79))
        self.assertFalse(rot.lifetime_drifted(MEAN, MEAN * 0.81))
        self.assertTrue(rot.lifetime_drifted(0.0, MEAN))
        self.assertTrue(rot.lifetime_drifted(MEAN, float("nan")))

    def test_allocation_record(self):
        alloc = rot.derive_budget_allocation(
            NOW, 6, 3, MEAN, lifetime_source="events", lifetime_samples=5
        )
        self.assertEqual(alloc.per_account_starts, 12)
        self.assertEqual(alloc.total_starts_24h, 72)
        self.assertAlmostEqual(alloc.mean_lifetime_h, 1.4488, places=4)
        self.assertFalse(alloc.fallback)
        self.assertEqual(alloc.as_dict()["reason"], "init")
        empty = rot.derive_budget_allocation(NOW, 0, 0, MEAN)
        self.assertEqual(empty.per_account_starts, 0)


class AllocationApplicationTest(unittest.TestCase):
    """手动优先 / 只替换 starts / 周预算 = 日预算×7。"""

    def test_manual_starts_wins(self):
        alloc = rot.derive_budget_allocation(NOW, 6, 3, MEAN)
        manual = rot.Budget(max_hours_24h=8.0, max_hours_7d=40.0, max_starts_24h=10)
        kept = rot.apply_budget_allocation(manual, alloc, starts_explicit=True)
        self.assertEqual(kept, manual)
        auto = rot.apply_budget_allocation(manual, alloc, starts_explicit=False)
        self.assertEqual(auto.max_starts_24h, 12)
        # 小时预算不动：starts 是次数，小时是 runtime 时长。
        self.assertEqual(auto.max_hours_24h, 8.0)
        self.assertEqual(auto.max_hours_7d, 40.0)

    def test_weekly_budget_is_seven_days(self):
        # 现有语义：7d 预算只有“滚动小时”口径（没有 7 天 starts），
        # 所以“周预算按日预算×7 同步”就是 168h = 24h×7，保持兼容。
        self.assertEqual(rc.DEFAULT_ACCOUNT_HOURS_7D, 168.0)
        self.assertEqual(rc.DEFAULT_ACCOUNT_BUDGET.max_hours_7d, 24.0 * 7)
        self.assertEqual(rc.DEFAULT_ACCOUNT_BUDGET.max_hours_24h, 24.0)
        # 动态调配只动 starts，小时预算保持模板值。
        alloc = rot.derive_budget_allocation(NOW, 6, 3, MEAN)
        effective = rot.apply_budget_allocation(rc.DEFAULT_ACCOUNT_BUDGET, alloc)
        self.assertEqual(effective.max_hours_7d, 168.0)
        self.assertEqual(effective.max_starts_24h, 12)


class _CtlFixture(unittest.TestCase):
    """控制器夹具：可变的账号列表 + 临时配置/状态文件。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.events_path = self.dir / "executor-events.jsonl"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        self.slugs = list(SIX_ACCOUNTS)
        self.write_config()
        self.mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def write_config(self, *, accounts: dict | None = None, **overrides) -> None:
        doc = {
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "pool": {"min_serving": 0},
            "accounts": accounts or {},
        }
        doc.update(overrides)
        self.config_path.write_text(json.dumps(doc))

    def controller(self, **kw) -> rc.RotationController:
        kw.setdefault("reachability_provider", lambda host, port: True)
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
            **kw,
        )

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())

    def capture_logs(self, ctl: rc.RotationController, now: float) -> list[str]:
        """跑一轮 tick 并返回 rotation logger 的 INFO 行。"""
        logger = logging_setup.get_logger("rotation")
        lines: list[str] = []

        class _Handler(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                lines.append(record.getMessage())

        handler = _Handler(level=logging.INFO)
        old_level = logger.level
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
        try:
            ctl.tick(now)
        finally:
            logger.removeHandler(handler)
            logger.setLevel(old_level)
        return lines


class ControllerAllocationTest(_CtlFixture):
    """控制器：N 变化立即重算、手动优先、寿命回退/漂移、不打断 bring-up。"""

    def test_default_six_accounts_derive_12(self):
        ctl = self.controller()
        ctl.tick(NOW)
        alloc = ctl._budget_alloc
        self.assertIsNotNone(alloc)
        self.assertEqual(alloc.accounts, 6)
        self.assertEqual(alloc.floor, 3)
        self.assertEqual(alloc.per_account_starts, 12)
        self.assertEqual(alloc.total_starts_24h, 72)
        self.assertEqual(alloc.lifetime_source, "fallback")
        self.assertEqual(alloc.mean_lifetime_s, MEAN)
        views, _ = ctl._account_views(NOW)
        self.assertTrue(all(v.budget.max_starts_24h == 12 for v in views))
        state = self.state()
        self.assertEqual(state["budget_allocation"]["per_account_starts"], 12)
        self.assertEqual(
            state["effective_starts_budget"],
            {slug: 12 for slug in SIX_ACCOUNTS},
        )

    def test_account_count_change_recomputes_immediately(self):
        self.slugs = list(SIX_ACCOUNTS[:4])
        ctl = self.controller()
        ctl.tick(NOW)
        self.assertEqual(ctl._budget_alloc.accounts, 4)
        self.assertEqual(ctl._budget_alloc.floor, 2)
        self.assertEqual(ctl._budget_alloc.per_account_starts, 12)

        # 加第 5 个账号：floor 2→3，每账号额度 12→15，必须**本 tick** 生效。
        self.slugs = list(SIX_ACCOUNTS[:5])
        lines = self.capture_logs(ctl, NOW + 30)
        alloc = ctl._budget_alloc
        self.assertEqual(alloc.accounts, 5)
        self.assertEqual(alloc.floor, 3)
        self.assertEqual(alloc.per_account_starts, 15)
        self.assertEqual(alloc.reason, "accounts_changed")
        self.assertEqual(alloc.total_starts_24h, 75)
        budget_lines = [ln for ln in lines if "starts budget allocated" in ln]
        self.assertEqual(len(budget_lines), 1)
        for token in ("N=5", "floor=3", "starts_per_account=15", "accounts_changed"):
            self.assertIn(token, budget_lines[0])
        # 新账号数立即反映到生效视图（不需要等下一个重读周期）。
        views, _ = ctl._account_views(NOW + 30)
        self.assertTrue(all(v.budget.max_starts_24h == 15 for v in views))

    def test_no_recompute_without_change(self):
        ctl = self.controller()
        ctl.tick(NOW)
        first = ctl._budget_alloc
        lines = self.capture_logs(ctl, NOW + 30)
        self.assertIs(ctl._budget_alloc, first)  # 复用上一次推导
        self.assertEqual([ln for ln in lines if "starts budget allocated" in ln], [])

    def test_manual_starts_is_respected(self):
        self.write_config(
            budgets_enabled=True,  # 预算总开关打开，手写 6 次才生效
            accounts={
                "cozzy1141": {
                    "backend": "colab-b",
                    "port": 19003,
                    # 手动只写 starts（不写小时）：手动优先，小时走模板。
                    "budget": {"max_starts_24h": 6},
                }
            }
        )
        ctl = self.controller()
        ctl.tick(NOW)
        self.assertEqual(ctl._budget_alloc.per_account_starts, 12)
        views, _ = ctl._account_views(NOW)
        by_slug = {v.slug: v.budget for v in views}
        self.assertEqual(by_slug["cozzy1141"].max_starts_24h, 6)
        self.assertEqual(by_slug["primary"].max_starts_24h, 12)
        self.assertEqual(self.state()["effective_starts_budget"]["cozzy1141"], 6)

    def test_auto_mapped_account_uses_derived_value(self):
        # 自动分配的账号（映射 source=auto、没人手写过预算）拿推导值，
        # 不再是模板里写死的 8。
        ctl = self.controller()
        ctl.tick(NOW)
        mapping = json.loads(self.account_map_path.read_text())
        auto = [
            slug
            for slug, entry in mapping["accounts"].items()
            if entry.get("source") == "auto"
        ]
        self.assertTrue(auto, "应至少有一个自动分配账号")
        effective = self.state()["effective_starts_budget"]
        for slug in auto:
            self.assertEqual(effective[slug], 12)

    def test_explicit_min_serving_drives_budget(self):
        # 显式 min_serving 压过派生 floor：N=6、min_serving=5 → floor 5 → 20。
        self.write_config(pool={"min_serving": 5})
        ctl = self.controller()
        ctl.tick(NOW)
        self.assertEqual(ctl._budget_alloc.floor, 5)
        self.assertEqual(ctl._budget_alloc.per_account_starts, 20)
        # 改回派生 floor（3）：floor_changed 也要触发重算。
        self.write_config(pool={"min_serving": 0})
        ctl.tick(NOW + 30)
        self.assertEqual(ctl._budget_alloc.reason, "floor_changed")
        self.assertEqual(ctl._budget_alloc.floor, 3)
        self.assertEqual(ctl._budget_alloc.per_account_starts, 12)

    def test_manual_hours_only_still_derives_starts(self):
        self.write_config(
            budgets_enabled=True,  # 打开预算开关，手写小时预算才生效
            accounts={
                "cozzy1141": {
                    "backend": "colab-b",
                    "port": 19003,
                    "budget": {"max_hours_24h": 8, "max_hours_7d": 40},
                }
            }
        )
        ctl = self.controller()
        ctl.tick(NOW)
        views, _ = ctl._account_views(NOW)
        by_slug = {v.slug: v.budget for v in views}
        self.assertEqual(by_slug["cozzy1141"].max_hours_24h, 8)
        self.assertEqual(by_slug["cozzy1141"].max_hours_7d, 40)
        self.assertEqual(by_slug["cozzy1141"].max_starts_24h, 12)

    def test_lifetime_from_executor_events(self):
        # 3 条确认死亡、uptime 都很短 → 均值 1810s → 需求 34.6 → clamp 20。
        # uptime 取不同值：去重键是 round(uptime/5)，相同值只算一票。
        self.events_path.write_text(
            "\n".join(
                json.dumps(
                    {
                        "name": "colab-a",
                        "dead_at": NOW - 60 * (i + 1),
                        "reason": "reset",
                        "uptime_s": 1800 + 10 * i,
                    }
                )
                for i in range(3)
            )
            + "\n"
        )
        ctl = self.controller()
        ctl.tick(NOW)
        alloc = ctl._budget_alloc
        self.assertEqual(alloc.lifetime_source, "events")
        self.assertGreaterEqual(alloc.lifetime_samples, 3)
        self.assertAlmostEqual(alloc.mean_lifetime_s, 1810.0, places=3)
        self.assertEqual(alloc.per_account_starts, rot.STARTS_BUDGET_MAX)

    def test_fallback_logged_when_history_is_thin(self):
        self.events_path.write_text(
            json.dumps(
                {"name": "colab-a", "dead_at": NOW - 60, "reason": "reset", "uptime_s": 900}
            )
            + "\n"
        )
        ctl = self.controller()
        lines = self.capture_logs(ctl, NOW)
        budget_lines = [ln for ln in lines if "starts budget allocated" in ln]
        self.assertEqual(len(budget_lines), 1)
        self.assertIn("source=fallback", budget_lines[0])
        self.assertIn("samples=1", budget_lines[0])
        self.assertIn(f"mean_lifetime_s={MEAN:.1f}", budget_lines[0])

    def test_lifetime_drift_recomputes(self):
        ctl = self.controller()
        ctl._lifetime_estimate = lambda now, rows=None: (MEAN, "events", 4)
        ctl.tick(NOW)
        self.assertEqual(ctl._budget_alloc.mean_lifetime_s, MEAN)
        self.assertEqual(ctl._budget_alloc.lifetime_source, "events")
        ctl._lifetime_estimate = lambda now, rows=None: (MEAN * 1.5, "events", 4)
        ctl.tick(NOW + 30)
        alloc = ctl._budget_alloc
        self.assertEqual(alloc.reason, "lifetime_drift")
        self.assertAlmostEqual(alloc.mean_lifetime_s, MEAN * 1.5, places=3)
        # 寿命变长 → 需求变小：12.01 / 1.5 = 8.01 → 8。
        self.assertEqual(alloc.per_account_starts, 8)

    def test_small_lifetime_drift_keeps_allocation(self):
        ctl = self.controller()
        ctl._lifetime_estimate = lambda now, rows=None: (MEAN, "events", 4)
        ctl.tick(NOW)
        first = ctl._budget_alloc
        ctl._lifetime_estimate = lambda now, rows=None: (MEAN * 1.1, "events", 4)
        ctl.tick(NOW + 30)
        self.assertIs(ctl._budget_alloc, first)  # ±20% 内不重算、不抖额度

    def test_recompute_does_not_interrupt_bringup(self):
        self.mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row(
                    "L2",
                    "cozzy1141",
                    "colab-b",
                    status=rot.STARTING,
                    role=rot.ROLE_WARM,
                ),
            ]
        )
        self.slugs = list(SIX_ACCOUNTS[:4])
        ctl = self.controller()
        ctl.tick(NOW)
        self.assertEqual(ctl._budget_alloc.per_account_starts, 12)
        # 加账号触发重算（floor 2→3，额度 12→15）：进行中的 bring-up 不能被打断。
        self.slugs = list(SIX_ACCOUNTS[:5])
        ctl.tick(NOW + 30)
        self.assertEqual(ctl._budget_alloc.reason, "accounts_changed")
        rows = {row["id"]: row for row in self.mgr.list()}
        self.assertEqual(rows["L2"]["status"], rot.STARTING)
        calls = [c for c in self.mgr.calls if c[0] in ("stop", "release_runtime")]
        self.assertEqual(calls, [])


class L5R3DynamicReplayTest(unittest.TestCase):
    """L5R3 窗口（02:12–03:20Z）用动态预算回放。"""

    def test_dynamic_default_keeps_floor3_projection(self):
        alloc, result = replay.replay_l5r3_dynamic()
        self.assertEqual(alloc.per_account_starts, 12)
        self.assertEqual(result.floor, 3)
        self.assertEqual(result.target, 3)
        self.assertEqual(result.deaths_seen, 5)
        self.assertEqual(result.deaths_unmatched, 0)
        # 与 L2FIX3 固定 8 的回放一致：预算已不是瓶颈，稳态 3 条的下探是
        # floor 语义（死一条就少一条，直到 bootstrap 完成）。
        self.assertAlmostEqual(result.ratio, 90.48 / 100.0, places=4)

    def test_budget_is_capable_of_one_buffer_resident(self):
        alloc, _ = replay.replay_l5r3_dynamic()
        mean_h = MEAN / 3600.0
        sustainable = alloc.total_starts_24h * mean_h / 24.0
        floor_plus_one_need = (alloc.floor + 1) * 24.0 / mean_h
        self.assertGreaterEqual(sustainable, alloc.floor + 1)
        self.assertLessEqual(floor_plus_one_need, alloc.total_starts_24h)

    def test_floor_plus_two_reaches_99_percent(self):
        # N=6 的 max_serving=5：min_serving=5 → 推导 20（clamp 上限，仍在
        # 公式内），5 条常驻吸收 L5R3 的 02:47:37 + 02:48:12 双死亡。
        alloc, result = replay.replay_l5r3_dynamic(min_serving=5, residents=5)
        self.assertEqual(alloc.floor, 5)
        self.assertEqual(alloc.per_account_starts, 20)
        self.assertGreaterEqual(result.ratio, 0.99)
        self.assertGreaterEqual(result.min_serviceable, 3)

    def test_projection_table_n4_n6_n8(self):
        table = replay.budget_projection_table()
        rows = {row["accounts"]: row for row in table["rows"]}
        self.assertEqual(set(rows), {4, 6, 8})
        for n, row in rows.items():
            self.assertEqual(row["starts_per_account"], 12)
            self.assertEqual(row["total_starts_24h"], 12 * n)
        self.assertEqual(rows[4]["floor"], 2)
        self.assertEqual(rows[6]["floor"], 3)
        self.assertEqual(rows[8]["floor"], 4)
        # 每档都够 floor（安全系数 1.45 的余量≥1.45×），但 floor+1 的
        # buffer 只在 (floor+1)/floor ≤ 1.45 时才白送：N=6/8 可以，
        # N=4（floor 2 → 1.5×）不行——这属于“预算差额来源”，报告里写明。
        for row in rows.values():
            self.assertGreaterEqual(row["sustainable_residents"], row["floor"])
        affordable = {
            n: row["floor_plus_one_needs_per_day"] <= row["total_starts_24h"]
            for n, row in rows.items()
        }
        self.assertEqual(affordable, {4: False, 6: True, 8: True})
        self.assertLessEqual(
            rows[6]["floor_plus_one_needs_per_day"], rows[6]["total_starts_24h"]
        )

    def test_capacity_math_agrees_with_dynamic_budget(self):
        # 旧口径：8/账号/天 的可持续 floor < 3（L2FIX3 的结论）。
        old = replay.capacity_math(accounts=6, floor=3, starts_cap_per_account=8)
        self.assertLess(old["caps"][8]["sustainable_floor"], 3.0)
        # 新口径：12/账号/天 的可持续 floor ≥ 4（floor+1 buffer）。
        new = replay.capacity_math(accounts=6, floor=3, starts_cap_per_account=12)
        self.assertTrue(new["caps"][12]["feasible"])
        self.assertGreaterEqual(new["caps"][12]["sustainable_floor"], 4.0)


class BudgetToggleTest(_CtlFixture):
    """COLAB-BUDGET-TOGGLE-20261211：顶层 budgets_enabled 默认 OFF。

    writer(survival-tiers.py) 只在 flag=true 时写账号预算；控制器这边必须
    对称地只在 flag=true 时**执行**它。关闭时文件里残留的 T4 4/30/6 不得
    卡住 hours/starts；starts 只保留按账号数动态推导的额度。
    """

    T4_BUDGET = {"max_hours_24h": 4, "max_hours_7d": 30, "max_starts_24h": 6}

    def write_toggle_config(self, *, flag: bool | None = None) -> None:
        accounts = {
            "primary": {
                "backend": "colab-a",
                "port": 19002,
                "budget": dict(self.T4_BUDGET),
            }
        }
        overrides = {} if flag is None else {"budgets_enabled": flag}
        self.write_config(accounts=accounts, **overrides)

    def _primary_budget(self, ctl: rc.RotationController) -> rot.Budget:
        views, _ = ctl._account_views(NOW)
        return next(v.budget for v in views if v.slug == "primary")

    def _exhaust_stale_budget(self, ctl: rc.RotationController) -> None:
        """6 次启动 + 25h runtime：旧 T4 预算(4/30/6)一定判“预算不足”。"""
        ledger = ctl._ledgers.setdefault("primary", rot.UsageLedger())
        for _ in range(6):
            ledger.record_start(NOW - 60.0)
        ledger.record_runtime(NOW - 25 * 3600.0, NOW)

    def test_absent_flag_ignores_account_budget(self):
        self.write_toggle_config()
        self.assertFalse(rc.load_budgets_enabled(self.config_path))
        ctl = self.controller()
        ctl.tick(NOW)
        budget = self._primary_budget(ctl)
        derived = ctl._budget_alloc.per_account_starts
        # hours 不设限；starts 只剩动态推导值，不再是文件里的 6。
        self.assertGreater(budget.max_hours_24h, 4.0)
        self.assertGreater(budget.max_hours_7d, 30.0)
        self.assertEqual(budget.max_starts_24h, derived)
        self.assertNotEqual(budget.max_starts_24h, 6)
        self.assertEqual(self.state()["effective_starts_budget"]["primary"], derived)
        self._exhaust_stale_budget(ctl)
        self.assertEqual(ctl._budget_block_reason("primary", NOW), "")

    def test_false_flag_ignores_account_budget(self):
        self.write_toggle_config(flag=False)
        ctl = self.controller()
        ctl.tick(NOW)
        budget = self._primary_budget(ctl)
        self.assertGreater(budget.max_hours_24h, 30.0)
        self.assertEqual(budget.max_starts_24h, ctl._budget_alloc.per_account_starts)
        self._exhaust_stale_budget(ctl)
        self.assertEqual(ctl._budget_block_reason("primary", NOW), "")

    def test_non_boolean_flag_defaults_off(self):
        self.write_toggle_config()
        doc = json.loads(self.config_path.read_text())
        doc["budgets_enabled"] = "true"  # 字符串不是显式 true
        self.config_path.write_text(json.dumps(doc))
        self.assertFalse(rc.load_budgets_enabled(self.config_path))
        ctl = self.controller()
        ctl.tick(NOW)
        self.assertGreater(self._primary_budget(ctl).max_hours_24h, 4.0)

    def test_true_flag_enforces_same_budget(self):
        self.write_toggle_config(flag=True)
        self.assertTrue(rc.load_budgets_enabled(self.config_path))
        ctl = self.controller()
        ctl.tick(NOW)
        budget = self._primary_budget(ctl)
        self.assertEqual(
            (
                budget.max_hours_24h,
                budget.max_hours_7d,
                budget.max_starts_24h,
            ),
            (4.0, 30.0, 6),
        )
        self.assertEqual(self.state()["effective_starts_budget"]["primary"], 6)
        self._exhaust_stale_budget(ctl)
        self.assertIn("预算不足", ctl._budget_block_reason("primary", NOW))

    def test_flag_flips_on_next_tick_without_restart(self):
        self.write_toggle_config(flag=False)
        ctl = self.controller()
        ctl.tick(NOW)
        self.assertGreater(self._primary_budget(ctl).max_hours_24h, 30.0)
        doc = json.loads(self.config_path.read_text())
        doc["budgets_enabled"] = True
        self.config_path.write_text(json.dumps(doc))
        ctl.tick(NOW + 30)
        budget = self._primary_budget(ctl)
        self.assertEqual((budget.max_hours_24h, budget.max_starts_24h), (4.0, 6))
        self.assertEqual(self.state()["effective_starts_budget"]["primary"], 6)


if __name__ == "__main__":
    unittest.main()
