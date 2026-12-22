#!/usr/bin/env python3
"""pool 扩容/租约健康/写盘健壮性的离线回归测试。

全部离线：假租约管理器 + 内存 JSON 配置，不碰网络、不碰真实 Colab。
每一项优化对应一个 TestCase 类，便于单独回滚对应的提交。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402

NOW = 2_000_000.0
HOUR = 3600.0


def acc(slug: str, backend: str) -> rot.AccountView:
    return rot.AccountView(
        slug=slug,
        backend=backend,
        budget=rot.Budget(max_hours_24h=24, max_hours_7d=100, max_starts_24h=20),
    )


def lease_row(
    lid: str,
    account: str,
    name: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    created: float = NOW - 1000,
    expires_at: float | None = NOW + 6 * HOUR,
    **kw,
) -> dict:
    row = {
        "id": lid,
        "account": account,
        "name": name,
        "status": status,
        "role": role,
        "created": created,
        "started": created,
        "expires_at": expires_at,
        "draining": False,
        "draining_since": None,
        "finished": None,
        "unassigned": False,
    }
    row.update(kw)
    return row


def view(row: dict) -> rot.LeaseView:
    return rot.LeaseView(
        id=row["id"],
        account=row["account"],
        name=row["name"],
        status=row["status"],
        role=row["role"],
        created=row["created"],
        started=row.get("started"),
        expires_at=row.get("expires_at"),
        draining=bool(row.get("draining")),
        draining_since=row.get("draining_since"),
        finished=row.get("finished"),
        unassigned=bool(row.get("unassigned")),
    )


def pool_cfg(**overrides) -> rot.RotationConfig:
    pool = {
        "enabled": True,
        # 这些用例测负载信号/pool 补位本身，不测常驻容量下限。
        "min_serving": 1,
        "scale_out_load_per_cpu": 7.5,
        "scale_out_ticks": 3,
        "scale_in_load_per_cpu": 1.5,
        "scale_in_minutes": 10.0,
        "drain_timeout_s": 600.0,
    }
    pool.update(overrides.pop("pool", {}))
    return rot.RotationConfig(enabled=True, proactive_reclaim=True, lead_s=3600.0, pool=rot.PoolConfig(**pool), **overrides)


def load_entry(**kw) -> dict:
    entry: dict = {"load1": 1.0, "cpu": 1.0, "sessions": 1, "max_sessions": 8}
    entry.update(kw)
    return entry


class FakeLeaseManager:
    """只记调用、不碰远端的 LeaseManager 替身。"""

    def __init__(self, rows: list[dict] | None = None) -> None:
        self.rows = [dict(r) for r in (rows or [])]
        self.calls: list[tuple] = []
        self.rotation_managed = False

    def list(self) -> list[dict]:
        return [dict(r) for r in self.rows]

    def _find(self, lease_id: str) -> dict:
        for row in self.rows:
            if row["id"] == lease_id:
                return row
        raise KeyError(lease_id)

    def create(self, account, *, name=None, role="active", ttl_s=None) -> dict:
        rec = lease_row(
            f"new-{len(self.rows)}",
            account,
            name or "colab-a",
            role=role,
            created=NOW,
            expires_at=NOW + (ttl_s or 0),
        )
        self.rows.append(rec)
        self.calls.append(("create", account, name, role, ttl_s))
        return dict(rec)

    def stop(self, lease_id, *, force_unassign=False, reason="rotation", **kw) -> dict:
        row = self._find(lease_id)
        row["status"] = "stopped"
        row["finished"] = NOW
        self.calls.append(("stop", lease_id, force_unassign, reason))
        return dict(row)

    def mark_draining(self, lease_id) -> dict:
        row = self._find(lease_id)
        row["draining"] = True
        row["draining_since"] = NOW
        self.calls.append(("mark_draining", lease_id))
        return dict(row)

    def clear_draining(self, lease_id) -> dict:
        row = self._find(lease_id)
        row["draining"] = False
        self.calls.append(("clear_draining", lease_id))
        return dict(row)

    def promote(self, lease_id) -> dict:
        row = self._find(lease_id)
        row["role"] = "active"
        row["draining"] = False
        self.calls.append(("promote", lease_id))
        return dict(row)

    def release_runtime(self, lease_id) -> dict:
        row = self._find(lease_id)
        row["unassigned"] = True
        self.calls.append(("release_runtime", lease_id))
        return dict(row)

    def find_by_name(self, name: str) -> dict | None:
        for row in self.rows:
            if row["name"] == name and row["status"] in ("starting", "active", "stopping"):
                return dict(row)
        return None


class ControllerFixture(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        self.write_config()

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def write_config(self, **pool):
        doc = {
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "accounts": {
                slug: {
                    "backend": backend,
                    "port": port,
                    "budget": {
                        "max_hours_24h": 8,
                        "max_hours_7d": 40,
                        "max_starts_24h": 10,
                    },
                }
                for slug, backend, port in (
                    ("primary", "colab-a", 19002),
                    ("cozzy1141", "colab-b", 19003),
                    ("cozzy1147", "colab-c", 19004),
                )
            },
        }
        # 这些用例测负载信号/接线，不测常驻容量下限：显式 floor=1。
        pool_doc = {"min_serving": 1}
        if pool:
            pool_doc.update({"enabled": True, "scale_out_load_per_cpu": 7.5, **pool})
        doc["pool"] = pool_doc
        self.config_path.write_text(json.dumps(doc))

    def controller(self, mgr, *, load=None, accounts=("primary", "cozzy1141", "cozzy1147")):
        kw = {}
        if load is not None:
            kw["backend_load_provider"] = lambda: load
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            accounts_provider=lambda: [
                {"slug": s, "enabled": True, "cooldown_until": 0.0, "consecutive_failures": 0}
                for s in accounts
            ],
            now=lambda: NOW,
            **kw,
        )

    def write_control(self, target="colab-a", targets=None, weights=None, generation=1):
        targets = targets or [target]
        self.control_path.parent.mkdir(parents=True, exist_ok=True)
        self.control_path.write_text(
            json.dumps(
                {
                    "version": 2,
                    "mode": "balance" if len(targets) > 1 else "single",
                    "target": target,
                    "targets": targets,
                    "weights": weights or {name: 1.0 for name in targets},
                    "generation": generation,
                    "updated": NOW,
                }
            )
        )

    def control(self) -> dict:
        return json.loads(self.control_path.read_text())

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())


# ── 1. 内存门与扩容触发脱节 ────────────────────────────────────────────────────


class MemoryAdmitRejectTest(ControllerFixture):
    """后端因内存被拒 admit 连续 2 tick → 扩容，独立于 load/reject。"""

    def test_plan_expands_after_two_memory_admit_rejects(self):
        plan = rot.plan(
            NOW,
            pool_cfg(),
            # 3 个账号：min_serving=1 的下限口径下允许 active+pool 两条服务租约。
            [acc("a", "colab-a"), acc("b", "colab-b"), acc("c", "colab-c")],
            [view(lease_row("L1", "a", "colab-a"))],
            backend_load={
                "colab-a": load_entry(load1=1, cpu=1, mem_reject_ticks=2, reject_ticks=0)
            },
        )
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual([(c.account, c.role) for c in creates], [("b", rot.ROLE_POOL)])
        self.assertEqual(plan.reason, "pool scale out")

    def test_plan_ignores_single_memory_reject_tick(self):
        plan = rot.plan(
            NOW,
            pool_cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [view(lease_row("L1", "a", "colab-a"))],
            backend_load={"colab-a": load_entry(mem_reject_ticks=1)},
        )
        self.assertEqual(plan.actions, [])

    def test_controller_counts_raw_memory_reject_signals_across_ticks(self):
        # reject_ticks 的增量点在控制器（_update_pool_load_state），不在 rotation.py。
        self.write_config(scale_out_ticks=3)
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        load = {"colab-a": {"load1": 1.0, "cpu": 1.0, "admit_rejected_reason": "memory"}}
        ctl = self.controller(mgr, load=load)

        ctl.tick(NOW)
        self.assertEqual(mgr.calls, [], "内存拒接 1 个 tick 不扩容")
        ctl.tick(NOW + 30)
        self.assertIn(("create", "cozzy1141", "colab-b", "pool", 21600.0), mgr.calls)


# ── 2. pool 租约 lost/failed 当 tick 补位 ──────────────────────────────────────


class LostPoolBackfillTest(ControllerFixture):
    def test_lost_pool_lease_backfills_without_load_signal(self):
        # 不等 hot_ticks/reject_ticks 攒够，backend_load=None 也要补。
        plan = rot.plan(
            NOW,
            pool_cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b"), acc("c", "colab-c")],
            [
                view(lease_row("L1", "a", "colab-a")),
                view(lease_row("L2", "b", "colab-b", role=rot.ROLE_POOL, status=rot.LOST)),
            ],
            backend_load=None,
        )
        self.assertEqual(plan.reason, "pool replace lost")
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual([(c.account, c.role) for c in creates], [("c", rot.ROLE_POOL)])

    def test_failed_pool_account_is_not_retried_same_tick(self):
        plan = rot.plan(
            NOW,
            pool_cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                view(lease_row("L1", "a", "colab-a")),
                view(lease_row("L2", "b", "colab-b", role=rot.ROLE_POOL, status=rot.FAILED)),
            ],
            backend_load=None,
        )
        self.assertEqual([a for a in plan.actions if isinstance(a, rot.CreateLease)], [])
        self.assertTrue(
            any(a.kind == "pool_replace_no_account" for a in plan.actions if isinstance(a, rot.Alert))
        )

    def test_backfill_waits_while_replacement_is_starting(self):
        plan = rot.plan(
            NOW,
            pool_cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b"), acc("c", "colab-c")],
            [
                view(lease_row("L1", "a", "colab-a")),
                view(lease_row("L2", "b", "colab-b", role=rot.ROLE_POOL, status=rot.LOST)),
                # 刚起的替换：bringup_grace_s 内算“还在路上”，必须等它。
                view(lease_row(
                    "L3", "c", "colab-c", role=rot.ROLE_POOL, status=rot.STARTING,
                    created=NOW - 10,
                )),
            ],
            backend_load=None,
        )
        self.assertEqual(plan.actions, [])

    def test_stalled_starting_does_not_block_backfill(self):
        # STARTING 超过 bringup_grace_s 仍未 READY = 卡住，不是“还在路上”。
        # 若仍按“任意 STARTING 就不补”，失联池成员会永远等一条起不来的租约，
        # 台数变薄后补位闭环断掉。并行额度由 max_parallel_bringups 兜住。
        plan = rot.plan(
            NOW,
            pool_cfg(),
            [acc(slug, f"colab-{slug}") for slug in "abcdef"],
            [
                view(lease_row("L1", "a", "colab-a")),
                view(lease_row("L2", "b", "colab-b", role=rot.ROLE_WARM)),
                view(lease_row("L3", "c", "colab-c", role=rot.ROLE_POOL)),
                view(lease_row("L4", "d", "colab-d", role=rot.ROLE_POOL)),
                view(lease_row(
                    "L5", "e", "colab-e", role=rot.ROLE_POOL, status=rot.LOST,
                    finished=NOW - 10,
                )),
                view(lease_row(
                    "L6", "e", "colab-e", role=rot.ROLE_POOL, status=rot.STARTING,
                    created=NOW - 600,
                )),
            ],
            backend_load=None,
        )
        self.assertEqual(plan.reason, "pool replace lost")
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual([(c.account, c.role) for c in creates], [("f", rot.ROLE_POOL)])

    def test_stalled_starting_respects_parallel_limit(self):
        # 卡住也受 max_parallel_bringups 约束：额度已满时不再叠加 bring-up。
        plan = rot.plan(
            NOW,
            pool_cfg(max_parallel_bringups=1),
            [acc(slug, f"colab-{slug}") for slug in "abcdef"],
            [
                view(lease_row("L1", "a", "colab-a")),
                view(lease_row("L2", "b", "colab-b", role=rot.ROLE_WARM)),
                view(lease_row("L3", "c", "colab-c", role=rot.ROLE_POOL)),
                view(lease_row("L4", "d", "colab-d", role=rot.ROLE_POOL)),
                view(lease_row(
                    "L5", "e", "colab-e", role=rot.ROLE_POOL, status=rot.LOST,
                    finished=NOW - 10,
                )),
                view(lease_row(
                    "L6", "e", "colab-e", role=rot.ROLE_POOL, status=rot.STARTING,
                    created=NOW - 600,
                )),
            ],
            backend_load=None,
        )
        self.assertEqual([a for a in plan.actions if isinstance(a, rot.CreateLease)], [])

    def test_controller_replaces_lost_pool_target_immediately(self):
        self.write_config(scale_out_ticks=3)
        self.write_control(target="colab-a", targets=["colab-a", "colab-b"])
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_POOL, status=rot.LOST),
            ]
        )
        ctl = self.controller(mgr, load={"colab-a": load_entry(), "colab-b": load_entry()})
        plan = ctl.tick(NOW)

        self.assertEqual(plan.reason, "pool replace lost")
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual([(c.account, c.role) for c in creates], [("cozzy1147", rot.ROLE_POOL)])
        self.assertIn(("create", "cozzy1147", "colab-c", "pool", 21600.0), mgr.calls)


# ── 3. 不对已 stopping 的租约重复发 StopLease ────────────────────────────────


class StopLeaseIdempotenceTest(ControllerFixture):
    def test_plan_does_not_repeat_stop_for_stopping_pool_member(self):
        plan = rot.plan(
            NOW,
            pool_cfg(),
            [acc("a", "colab-a"), acc("b", "colab-b")],
            [
                view(lease_row("L1", "a", "colab-a")),
                view(
                    lease_row(
                        "L2",
                        "b",
                        "colab-b",
                        role=rot.ROLE_POOL,
                        status=rot.STOPPING,
                        draining=True,
                        draining_since=NOW - 2000,
                    )
                ),
            ],
            backend_load={"colab-b": load_entry(connections=0)},
        )
        self.assertEqual([a for a in plan.actions if isinstance(a, rot.StopLease)], [])

    def test_execute_skips_stop_when_lease_already_stopping(self):
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_POOL, status=rot.STOPPING),
            ]
        )
        ctl = self.controller(mgr)
        plan = rot.Plan(
            now=NOW,
            actions=[rot.StopLease("L2"), rot.StopLease("L2")],
        )
        ctl._execute(plan, NOW, {r["id"]: view(r) for r in mgr.list()})
        self.assertEqual([c for c in mgr.calls if c[0] == "stop"], [])

    def test_execute_stops_each_lease_only_once_per_tick(self):
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_POOL),
            ]
        )
        ctl = self.controller(mgr)
        plan = rot.Plan(now=NOW, actions=[rot.StopLease("L2"), rot.StopLease("L2")])
        ctl._execute(plan, NOW, {r["id"]: view(r) for r in mgr.list()})
        self.assertEqual([c for c in mgr.calls if c[0] == "stop"], [("stop", "L2", False, "rotation")])


# ── 4. 死租约立刻从 proxy targets 摘掉 ───────────────────────────────────────


class DeadProxyTargetTest(ControllerFixture):
    def test_lost_pool_backend_is_removed_from_targets(self):
        self.write_control(target="colab-a", targets=["colab-a", "colab-b"])
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_POOL, status=rot.LOST),
            ]
        )
        ctl = self.controller(mgr)
        ctl.tick(NOW)

        control = self.control()
        self.assertEqual(control["target"], "colab-a")
        self.assertEqual(control["targets"], ["colab-a"])
        self.assertEqual(control["generation"], 2)
        self.assertEqual(self.state()["proxy"]["targets"], ["colab-a"])

    def test_failed_pool_backend_is_removed_from_targets(self):
        self.write_control(target="colab-a", targets=["colab-a", "colab-b"])
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_POOL, status=rot.FAILED),
            ]
        )
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        self.assertEqual(self.control()["targets"], ["colab-a"])

    def test_expired_active_target_falls_back_to_healthy_pool_backend(self):
        self.write_control(target="colab-a", targets=["colab-a", "colab-b"])
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a", expires_at=NOW - 1),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_POOL),
            ]
        )
        ctl = self.controller(mgr, accounts=())  # 不让轮转新建租约干扰 target 判定
        ctl.tick(NOW)

        control = self.control()
        self.assertNotIn("colab-a", control["targets"])
        self.assertEqual(control["target"], "colab-b")
        self.assertEqual(control["targets"], ["colab-b"])


# ── 5. 磁盘写失败不阻塞 tick + 水位告警 ──────────────────────────────────────


class DiskWatermarkTest(ControllerFixture):
    def test_write_failure_is_alerted_retried_and_does_not_block_tick(self):
        # 初始 target 指向 colab-b，本轮会切回 colab-a → 控制文件也会写盘。
        self.write_control(target="colab-b", targets=["colab-a", "colab-b"])
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        real_write = rc._atomic_write_json
        attempts = []

        # 只让“状态 + 控制”这两个文件写失败（账号映射文件的写入不算在内）。
        important = {self.state_path, self.control_path}

        def flaky_write(path, doc):
            attempts.append(Path(path))
            if Path(path) in important and len([p for p in attempts if p in important]) <= 2:
                raise OSError(28, "No space left on device")
            return real_write(path, doc)

        with mock.patch.object(rc, "_atomic_write_json", side_effect=flaky_write):
            plan = ctl.tick(NOW)
            self.assertEqual(plan.reason, "healthy, remaining=21600s")
            snap = ctl.snapshot()
            self.assertTrue(any(a["kind"] == "disk_write_failed" for a in snap["alerts"]))
            self.assertEqual(snap["pending_disk_writes"], 2)
            self.assertFalse(self.state_path.exists())

        ctl.tick(NOW + 30)  # 后台重试：先补写上一轮的两个文件，再写本轮
        snap = ctl.snapshot()
        self.assertEqual(snap["pending_disk_writes"], 0)
        self.assertTrue(self.state_path.exists())
        self.assertEqual(json.loads(self.state_path.read_text())["updated"], NOW + 30)

    def test_disk_watermark_alerts_at_2g_and_500m(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        with mock.patch.object(
            rc.RotationController,
            "_disk_free_bytes",
            return_value=rc.DISK_WARN_BYTES - 1,
        ):
            ctl = self.controller(mgr)
            ctl.tick(NOW)
            kinds = [a["kind"] for a in ctl.snapshot()["alerts"]]
            self.assertIn("disk_low", kinds)
            self.assertNotIn("disk_critical", kinds)

        logging_setup.reset("rotation")
        self.state_path.unlink(missing_ok=True)  # 不让上一台控制器的 alert 混进来
        with mock.patch.object(
            rc.RotationController,
            "_disk_free_bytes",
            return_value=rc.DISK_CRITICAL_BYTES - 1,
        ):
            ctl = self.controller(mgr)
            ctl.tick(NOW)
            kinds = [a["kind"] for a in ctl.snapshot()["alerts"]]
            self.assertIn("disk_critical", kinds)
        self.assertEqual(rc.DISK_WARN_BYTES, 2 * 1024**3)
        self.assertEqual(rc.DISK_CRITICAL_BYTES, 500 * 1024**2)


if __name__ == "__main__":
    unittest.main()
