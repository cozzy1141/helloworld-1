#!/usr/bin/env python3
"""档位加权选号 / 缩容顺序的离线测试（调度设计 §4.2）。

覆盖：
* T4 不接班（仅探针级使用）；
* T3 只在 T1/T2 全部不可用时兜底；
* 档位偏好 T1 > T2 > T3；
* 档位文件缺失 / 过期（>2h）/ 损坏时回落原有选号逻辑；
* 缩容释放顺序：低档位先释放，同档剩余时间长的后释放。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import rotation as rot  # noqa: E402
import survival_tiers  # noqa: E402

NOW = 1_000_000.0
HOUR = 3600.0


def generous(**kw) -> rot.Budget:
    kw.setdefault("max_hours_24h", 8.0)
    kw.setdefault("max_hours_7d", 40.0)
    return rot.Budget(**kw)


def acc(slug: str, backend: str, **kw) -> rot.AccountView:
    kw.setdefault("budget", generous())
    return rot.AccountView(slug=slug, backend=backend, **kw)


def cfg(**kw) -> rot.RotationConfig:
    kw.setdefault("enabled", True)
    kw.setdefault("proactive_reclaim", True)
    return rot.RotationConfig(**kw)


def pool_cfg(**kw) -> rot.PoolConfig:
    kw.setdefault("enabled", True)
    return rot.PoolConfig(**kw)


def cfg_pool(**kw) -> rot.RotationConfig:
    pool_kw = kw.pop("pool", {})
    return cfg(pool=pool_cfg(**pool_kw), **kw)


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


def pool_lease(lid: str, account: str, name: str, **kw) -> rot.LeaseView:
    kw.setdefault("status", rot.ACTIVE)
    kw.setdefault("expires_at", NOW + 36000)
    return lease(lid, account, name, role=rot.ROLE_POOL, **kw)


def load_entry(
    *,
    load1: float | None = None,
    cpu: float | None = None,
    sessions: int | None = None,
    max_sessions: int | None = None,
    hot_ticks: int = 0,
    reject_ticks: int = 0,
    low_since: float | None = None,
    connections: int | None = None,
) -> dict:
    entry: dict = {"hot_ticks": hot_ticks, "reject_ticks": reject_ticks}
    if load1 is not None:
        entry["load1"] = load1
    if cpu is not None:
        entry["cpu"] = cpu
    if sessions is not None:
        entry["sessions"] = sessions
    if max_sessions is not None:
        entry["max_sessions"] = max_sessions
    if low_since is not None:
        entry["low_since"] = low_since
    if connections is not None:
        entry["connections"] = connections
    return entry


def pick(accounts, leases=(), **kw):
    chosen, _rows = rot.pick_account(NOW, cfg(), accounts, list(leases), **kw)
    return chosen


class TierSelectionTest(unittest.TestCase):
    def test_t4_never_selected_as_successor(self):
        accounts = [acc("a", "colab-a", tier="T4")]
        self.assertIsNone(pick(accounts))

    def test_t4_excluded_even_when_only_t3_remains(self):
        accounts = [acc("a", "colab-a", tier="T4"), acc("b", "colab-b", tier="T3")]
        chosen = pick(accounts)
        self.assertIsNotNone(chosen)
        self.assertEqual(chosen.slug, "b")

    def test_tier_gating_is_visible_in_candidate_rows(self):
        # 全 T4：选不到人，候选行必须把“档位门控”写成 explicit 原因，
        # 否则线上只看到“没有可用账号”，误以为账号空闲却被资格检查挡住。
        accounts = [acc("a", "colab-a", tier="T4"), acc("b", "colab-b", tier="T4")]
        chosen, rows = rot.pick_account(NOW, cfg(), accounts, [])
        self.assertIsNone(chosen)
        by_slug = {row["slug"]: row for row in rows}
        for slug in ("a", "b"):
            self.assertFalse(by_slug[slug]["ok"])
            self.assertEqual(by_slug[slug]["blocked_by"], "tier")
            self.assertIn("档位门控", by_slug[slug]["reason"])

    def test_tier_gating_marks_only_dropped_rows(self):
        accounts = [acc("t3", "colab-a", tier="T3"), acc("t4", "colab-b", tier="T4")]
        chosen, rows = rot.pick_account(NOW, cfg(), accounts, [])
        self.assertEqual(chosen.slug, "t3")
        by_slug = {row["slug"]: row for row in rows}
        self.assertTrue(by_slug["t3"]["ok"])
        self.assertFalse(by_slug["t4"]["ok"])
        self.assertEqual(by_slug["t4"]["blocked_by"], "tier")

    def test_t3_only_as_fallback_when_t1_t2_unavailable(self):
        # T3 的 last_used 更旧（原逻辑会先选它），但 T1 存在时 T3 必须让位。
        accounts = [
            acc("t1", "colab-a", tier="T1", last_used=NOW - 3600),
            acc("t3", "colab-b", tier="T3", last_used=0.0),
        ]
        self.assertEqual(pick(accounts).slug, "t1")

    def test_t3_selected_when_no_t1_t2(self):
        accounts = [
            acc("t3", "colab-a", tier="T3", last_used=NOW - 3600),
            acc("t4", "colab-b", tier="T4", last_used=0.0),
        ]
        self.assertEqual(pick(accounts).slug, "t3")

    def test_tier_preference_beats_last_used(self):
        # T2 更闲（last_used 更旧），但 T1 优先。
        accounts = [
            acc("t1", "colab-a", tier="T1", last_used=NOW - 3600),
            acc("t2", "colab-b", tier="T2", last_used=0.0),
        ]
        self.assertEqual(pick(accounts).slug, "t1")

    def test_rows_carry_tier(self):
        accounts = [acc("a", "colab-a", tier="T2")]
        _, rows = rot.pick_account(NOW, cfg(), accounts, [])
        self.assertEqual(rows[0]["tier"], "T2")

    def test_unknown_tier_falls_back_without_excluding(self):
        # 无档位数据：不排除任何账号，等价于原有排序（last_used 优先）。
        accounts = [
            acc("a", "colab-a", last_used=NOW - 3600),
            acc("b", "colab-b", last_used=None),
        ]
        self.assertEqual(pick(accounts).slug, "b")


class TierFileFallbackTest(unittest.TestCase):
    def test_missing_file_is_empty_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            snap = survival_tiers.load_tiers(Path(tmp) / "nope.json", now=NOW)
        self.assertFalse(snap.available)
        self.assertEqual(snap.reason, "missing")

    def test_stale_file_is_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "survival-tiers.json"
            path.write_text(
                json.dumps({"updated_at": NOW - 3 * HOUR, "tiers": {"a": "T1"}}),
                encoding="utf-8",
            )
            snap = survival_tiers.load_tiers(path, now=NOW)
        self.assertFalse(snap.available)
        self.assertEqual(snap.reason, "stale")
        self.assertEqual(snap.updated_at, NOW - 3 * HOUR)

    def test_fresh_file_is_loaded(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "survival-tiers.json"
            path.write_text(
                json.dumps({"updated_at": NOW - 60, "tiers": {"a": "T1", "b": "T4"}}),
                encoding="utf-8",
            )
            snap = survival_tiers.load_tiers(path, now=NOW)
        self.assertTrue(snap.available)
        self.assertEqual(snap.tier_for("a"), "T1")
        self.assertEqual(snap.tier_for("missing", "b"), "T4")

    def test_corrupt_file_is_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "survival-tiers.json"
            path.write_text("{not json", encoding="utf-8")
            snap = survival_tiers.load_tiers(path, now=NOW)
        self.assertFalse(snap.available)
        self.assertEqual(snap.reason, "invalid")

    def test_tier_shapes_are_supported(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "survival-tiers.json"
            path.write_text(
                json.dumps(
                    {
                        "updated_at": NOW,
                        "tiers": {"T1": ["x"], "y": {"tier": "T2"}, "z": "3"},
                    }
                ),
                encoding="utf-8",
            )
            snap = survival_tiers.load_tiers(path, now=NOW)
        self.assertEqual(snap.tier_for("x"), "T1")
        self.assertEqual(snap.tier_for("y"), "T2")
        self.assertEqual(snap.tier_for("z"), "T3")


class ShrinkOrderTest(unittest.TestCase):
    def _active(self, **kw):
        kw.setdefault("expires_at", NOW + 6 * HOUR)
        return lease("L1", "a", "colab-a", **kw)

    def _cool(self, load1: float, sessions: int = 1) -> dict:
        return load_entry(
            load1=load1,
            cpu=1,
            sessions=sessions,
            max_sessions=8,
            low_since=NOW - 11 * 60,
            connections=0,
        )

    def test_lower_tier_released_first(self):
        # T4 成员负载更高（原逻辑会先缩更闲的 T2），档位加权必须缩 T4。
        leases = [
            self._active(),
            pool_lease("L2", "b", "colab-b"),
            pool_lease("L3", "c", "colab-c"),
        ]
        accounts = [
            acc("a", "colab-a", tier="T1"),
            acc("b", "colab-b", tier="T4"),
            acc("c", "colab-c", tier="T2"),
        ]
        p = rot.plan(
            NOW,
            cfg_pool(),
            accounts,
            leases,
            backend_load={
                "colab-a": self._cool(0.2),
                "colab-b": self._cool(1.2),
                "colab-c": self._cool(0.1),
            },
        )
        self.assertEqual(p.reason, "pool scale in")
        drains = [a for a in p.actions if isinstance(a, rot.MarkDraining)]
        self.assertEqual([d.lease_id for d in drains], ["L2"])

    def test_same_tier_shortest_remaining_released_first(self):
        # 同档 T2：L2 剩余 2000s、L3 剩余 20000s → 先释放剩余更短的 L2。
        leases = [
            self._active(),
            pool_lease("L2", "b", "colab-b", expires_at=NOW + 2000),
            pool_lease("L3", "c", "colab-c", expires_at=NOW + 20000),
        ]
        accounts = [
            acc("a", "colab-a", tier="T1"),
            acc("b", "colab-b", tier="T2"),
            acc("c", "colab-c", tier="T2"),
        ]
        p = rot.plan(
            NOW,
            cfg_pool(),
            accounts,
            leases,
            backend_load={
                "colab-a": self._cool(0.2),
                "colab-b": self._cool(0.9),
                "colab-c": self._cool(0.1),
            },
        )
        drains = [a for a in p.actions if isinstance(a, rot.MarkDraining)]
        self.assertEqual([d.lease_id for d in drains], ["L2"])

    def test_no_tier_falls_back_to_idlest(self):
        leases = [
            self._active(),
            pool_lease("L2", "b", "colab-b"),
            pool_lease("L3", "c", "colab-c"),
        ]
        accounts = [acc("a", "colab-a"), acc("b", "colab-b"), acc("c", "colab-c")]
        p = rot.plan(
            NOW,
            cfg_pool(),
            accounts,
            leases,
            backend_load={
                "colab-a": self._cool(0.2),
                "colab-b": self._cool(1.2),
                "colab-c": self._cool(0.1),
            },
        )
        drains = [a for a in p.actions if isinstance(a, rot.MarkDraining)]
        self.assertEqual([d.lease_id for d in drains], ["L3"])


if __name__ == "__main__":
    unittest.main()
