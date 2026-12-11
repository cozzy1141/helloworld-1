#!/usr/bin/env python3
"""ROOTFIX-L1：动态账号分配 + 常驻双租约 + 死亡事件/退避（离线）。

覆盖 2026-12-01 晚 Colab 大面积回收导致的会话取消：
* 账号数不再写死 4 个：新增账号自动分配 ``colab-<字母>`` + 空闲端口，
  持久化到状态侧映射文件，手写 rotation.json 永远优先；
* primary 从通用 ``colab``(:19002) 迁到独立端口的完整路径；
* ``min_serving`` 不足立即补租约（不看负载/lead 窗口）；
* bring-up 失败指数退避（1m→2m→4m→8m→15m），成功 READY 清零；
* bridge 死亡事件把探活失败计数抬到“下一次失败即 lost”；
* 预算预警 ``kind=budget_warning`` 跨阈值只发一次。

全部离线：假租约管理器 + 内存 JSON，不碰网络、不碰真实 Colab。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402

NOW = 3_000_000.0
HOUR = 3600.0

SIX_ACCOUNTS = (
    "primary",
    "cozzy1141",
    "cozzy1147",
    "cozzy1148",
    "cozzy1149",
    "cozzy1178",
)


def account_dicts(*slugs: str) -> list[dict]:
    return [
        {
            "slug": slug,
            "enabled": True,
            "cooldown_until": 0.0,
            "consecutive_failures": 0,
            "last_used": None,
        }
        for slug in slugs
    ]


def generous_budget() -> dict:
    return {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10}


def lease_row(
    lid: str,
    account: str,
    name: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    created: float = NOW - 10000,
    finished: float | None = None,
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
        "expires_at": NOW + 20000,
        "draining": False,
        "draining_since": None,
        "finished": finished,
        "unassigned": False,
        "probe_failures": 0,
        "degraded": False,
    }
    row.update(kw)
    return row


class FakeLeaseManager:
    """只记调用、不碰远端的 LeaseManager 替身（含死亡事件入口）。"""

    def __init__(self, rows: list[dict] | None = None) -> None:
        self.rows = [dict(r) for r in (rows or [])]
        self.calls: list[tuple] = []
        self.death_events: list[dict] = []
        self.rotation_managed = False

    def list(self) -> list[dict]:
        return [dict(r) for r in self.rows]

    def _find(self, lease_id: str) -> dict:
        for row in self.rows:
            if row["id"] == lease_id:
                return row
        raise KeyError(lease_id)

    def create(
        self, account: str, *, name: str | None = None, role: str = "active", ttl_s=None
    ) -> dict:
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

    def stop(self, lease_id: str, *, force_unassign=False, reason="rotation", **kw) -> dict:
        row = self._find(lease_id)
        row["status"] = "stopped"
        row["finished"] = NOW
        self.calls.append(("stop", lease_id, force_unassign, reason))
        return dict(row)

    def promote(self, lease_id: str, **kw) -> dict:
        row = self._find(lease_id)
        row["role"] = rot.ROLE_ACTIVE
        self.calls.append(("promote", lease_id))
        return dict(row)

    def mark_draining(self, lease_id: str, **kw) -> dict:
        row = self._find(lease_id)
        row["draining"] = True
        row["draining_since"] = NOW
        self.calls.append(("mark_draining", lease_id))
        return dict(row)

    def clear_draining(self, lease_id: str, **kw) -> dict:
        row = self._find(lease_id)
        row["draining"] = False
        row["draining_since"] = None
        self.calls.append(("clear_draining", lease_id))
        return dict(row)

    def release_runtime(self, lease_id: str, **kw) -> dict:
        self.calls.append(("release_runtime", lease_id))
        return {"id": lease_id, "status": "stopped"}

    def find_by_name(self, name: str):
        for row in self.rows:
            if row.get("name") == name and row.get("status") in rot.HOLDING_STATUSES:
                return row
        return None

    def note_abnormal_disconnect(self, backend: str, **kw):
        self.death_events.append({"backend": backend, **kw})
        return {"id": "x", "probe_failures": 3}


class DualLeaseFixture(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        self.events_path = self.dir / "executor-events.jsonl"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        self.write_config()

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def write_config(self, *, accounts=None, pool=None, **overrides) -> None:
        doc = {
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "accounts": accounts
            if accounts is not None
            else {
                "primary": {
                    "backend": "colab-a",
                    "port": 19002,
                    "budget": generous_budget(),
                },
                "cozzy1141": {
                    "backend": "colab-b",
                    "port": 19003,
                    "budget": generous_budget(),
                },
            },
        }
        if pool is not None:
            doc["pool"] = pool
        doc.update(overrides)
        self.config_path.write_text(json.dumps(doc))

    def controller(self, mgr, *, slugs=SIX_ACCOUNTS, **kw):
        # 默认“端口可达”：本文件的用例聚焦迁移/轮转状态机，探活验证由
        # tests/test_rotation_reachability.py 专门覆盖。
        kw.setdefault("reachability_provider", lambda host, port: True)
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            executor_events_path=self.events_path,
            account_map_path=self.account_map_path,
            accounts_provider=lambda: account_dicts(*slugs),
            now=lambda: NOW,
            **kw,
        )

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())

    def mapping(self) -> dict:
        return json.loads(self.account_map_path.read_text())


# ── 1. 动态账号分配 ─────────────────────────────────────────────────────────


class DynamicAllocationTest(DualLeaseFixture):
    def test_six_accounts_get_distinct_backends_and_ports(self):
        ctl = self.controller(FakeLeaseManager([lease_row("L1", "primary", "colab-a")]))
        ctl.tick(NOW)

        table = {slug: (ac.backend, ac.port) for slug, ac in ctl.account_configs.items()}
        # 手写映射优先：primary/cozzy1141 保持原样。
        self.assertEqual(table["primary"], ("colab-a", 19002))
        self.assertEqual(table["cozzy1141"], ("colab-b", 19003))
        # 内置映射（历史手工）：colab-c/d。
        self.assertEqual(table["cozzy1147"], ("colab-c", 19004))
        self.assertEqual(table["cozzy1149"], ("colab-d", 19005))
        # 两个真正的新账号自动分配：colab-e/f；19006 预留给 primary 端口迁移。
        self.assertEqual(table["cozzy1148"], ("colab-e", 19007))
        self.assertEqual(table["cozzy1178"], ("colab-f", 19008))
        backends = [backend for backend, _ in table.values()]
        ports = [port for _, port in table.values()]
        self.assertEqual(len(set(backends)), 6, "backend 必须互不相同")
        self.assertEqual(len(set(ports)), 6, "端口必须互不相同")
        # 自动分配的账号拿默认预算模板（24h/168h/8 次启动）。
        self.assertEqual(ctl.account_configs["cozzy1148"].budget, rot.Budget(24.0, 168.0, 8))

    def test_mapping_persisted_to_state_file_and_not_rotation_json(self):
        before = self.config_path.read_text()
        ctl = self.controller(FakeLeaseManager())
        ctl.tick(NOW)
        doc = self.mapping()
        self.assertEqual(doc["accounts"]["cozzy1148"]["backend"], "colab-e")
        self.assertEqual(doc["accounts"]["cozzy1148"]["port"], 19007)
        self.assertEqual(doc["accounts"]["cozzy1148"]["source"], "auto")
        # 用户手写的 rotation.json 一个字节都不改。
        self.assertEqual(self.config_path.read_text(), before)

    def test_mapping_stable_across_ticks_and_restarts(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        first = {slug: (ac.backend, ac.port) for slug, ac in ctl.account_configs.items()}
        ctl.tick(NOW + 30)
        self.assertEqual(
            {slug: (ac.backend, ac.port) for slug, ac in ctl.account_configs.items()}, first
        )
        # 模拟进程重启：新控制器读同一份状态侧映射文件。
        ctl2 = self.controller(mgr)
        ctl2.tick(NOW + 60)
        self.assertEqual(
            {slug: (ac.backend, ac.port) for slug, ac in ctl2.account_configs.items()}, first
        )
        # 端口/backend 不回收：账号暂时不出现也不重新分配给别人。
        ctl3 = self.controller(mgr, slugs=("primary", "cozzy1141", "cozzy1147"))
        ctl3.tick(NOW + 90)
        self.assertEqual(ctl3.account_configs["cozzy1147"].backend, "colab-c")
        self.assertEqual(ctl3.account_configs["cozzy1147"].port, 19004)

    def test_config_reload_keeps_auto_mapping(self):
        # 回归：_reload_config 曾经不带 mapping_path，重读配置会把已分配的
        # colab-e/f 丢掉、下一 tick 重新发新字母（映射不稳定、端口漂移）。
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        first = {slug: (ac.backend, ac.port) for slug, ac in ctl.account_configs.items()}
        doc = json.loads(self.config_path.read_text())
        doc["lead_s"] = 3000  # 触发 mtime/内容变化 → tick 内重读配置
        self.config_path.write_text(json.dumps(doc))
        ctl.tick(NOW + 30)
        self.assertEqual(
            {slug: (ac.backend, ac.port) for slug, ac in ctl.account_configs.items()}, first
        )

    def test_manual_mapping_wins_over_auto(self):
        self.write_config(
            accounts={
                "primary": {"backend": "colab-a", "port": 19002, "budget": generous_budget()},
                "cozzy1148": {"backend": "colab-z", "port": 19009, "budget": generous_budget()},
            }
        )
        ctl = self.controller(FakeLeaseManager())
        ctl.tick(NOW)
        self.assertEqual(ctl.account_configs["cozzy1148"].backend, "colab-z")
        self.assertEqual(ctl.account_configs["cozzy1148"].port, 19009)
        # 手写映射不写进自动映射文件（避免下次启动覆盖用户意图）。
        self.assertNotIn("cozzy1148", self.mapping()["accounts"])

    def test_pool_sizing_uses_actual_account_count(self):
        ctl = self.controller(FakeLeaseManager([lease_row("L1", "primary", "colab-a")]))
        ctl.tick(NOW)
        capacity = self.state()["capacity"]
        self.assertEqual(capacity["accounts"], 6)
        self.assertEqual(capacity["min_serving"], 3, "N=6 → ceil(6/2)=3")
        self.assertEqual(capacity["max_serving"], 5, "始终留 1 个账号做储备")
        # 状态文件里能直接看到最终账号→backend/端口表。
        table = self.state()["account_backends"]
        self.assertEqual(table["cozzy1149"], {"backend": "colab-d", "port": 19005})
        self.assertEqual(table["cozzy1148"], {"backend": "colab-e", "port": 19007})

    def test_min_serving_shortage_creates_lease_same_tick(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        plan = ctl.tick(NOW)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertEqual(creates[0].role, rot.ROLE_WARM)
        self.assertEqual(creates[0].account, "cozzy1141")
        self.assertEqual(creates[0].backend, "colab-b")
        self.assertIn(("create", "cozzy1141", "colab-b", "warm", creates[0].ttl_s), mgr.calls)


class DegradedHandoverTest(DualLeaseFixture):
    def test_degraded_active_hands_over_to_ready_warm(self):
        # 探活 degraded（bridge 已停接新会话）→ 有 READY warm 就提前交接，
        # 不必等 lead 窗口（否则降级实例会一直占着服务位）。
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a", degraded=True),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_WARM),
            ]
        )
        ctl = self.controller(mgr, slugs=("primary", "cozzy1141"))
        plan = ctl.tick(NOW)
        self.assertEqual(plan.reason, "successor ready -> drain")
        drains = [a for a in plan.actions if isinstance(a, rot.MarkDraining)]
        self.assertEqual([d.lease_id for d in drains], ["L1"])
        self.assertIn(("mark_draining", "L1"), mgr.calls)

    def test_healthy_active_stays_when_warm_ready(self):
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_WARM),
            ]
        )
        ctl = self.controller(mgr, slugs=("primary", "cozzy1141"))
        for offset in (0, 30, 60):
            plan = ctl.tick(NOW + offset)
            self.assertNotIn("mark_draining", [c[0] for c in mgr.calls])
        self.assertEqual(plan.reason, "warm ready, active healthy")


# ── 2. primary 端口迁移 ─────────────────────────────────────────────────────


class PrimaryPortMigrationTest(DualLeaseFixture):
    def test_migration_path_from_generic_port(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr, slugs=("primary", "cozzy1141"))
        ctl.tick(NOW)
        migration = self.mapping()["migrations"]["primary"]
        self.assertEqual(migration["state"], "pending")
        self.assertEqual(migration["from_port"], 19002)
        self.assertEqual(migration["to_port"], 19006, "19002…19005 已占用 → 第一个空闲端口")
        # 迁移未生效：正在服务的 primary 仍用旧端口（通用 colab 同占 19002）。
        self.assertEqual(ctl.account_configs["primary"].port, 19002)
        self.assertEqual(ctl.proxy_upstreams()["colab-a"], ("127.0.0.1", 19002))

        # primary 没有 holding 租约的下一 tick → 迁移生效。
        mgr.rows = []
        ctl.tick(NOW + 30)
        self.assertEqual(self.mapping()["migrations"]["primary"]["state"], "done")
        self.assertEqual(ctl.account_configs["primary"].port, 19006)
        self.assertEqual(ctl.proxy_upstreams()["colab-a"], ("127.0.0.1", 19006))

    def test_migration_not_applied_while_lease_holds(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr, slugs=("primary", "cozzy1141"))
        for offset in (0, 30, 60):
            ctl.tick(NOW + offset)
        self.assertEqual(self.mapping()["migrations"]["primary"]["state"], "pending")
        self.assertEqual(ctl.account_configs["primary"].port, 19002)


# ── 3. bring-up 失败退避 ────────────────────────────────────────────────────


class BringupBackoffTest(DualLeaseFixture):
    def test_failed_bringup_backs_off_and_persists(self):
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                # 从未 READY（started=None）就 FAILED：典型拉起失败。
                lease_row(
                    "L2",
                    "cozzy1141",
                    "colab-b",
                    role=rot.ROLE_WARM,
                    status=rot.FAILED,
                    created=NOW - 30,
                    finished=NOW - 10,
                    started=None,
                ),
            ]
        )
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        backoff = self.state()["bringup_backoff"]
        self.assertIn("cozzy1141", backoff)
        self.assertEqual(backoff["cozzy1141"]["failures"], 1)
        self.assertEqual(backoff["cozzy1141"]["until"], NOW + 60.0, "第一次退避 1 分钟")
        # 退避中的账号被跳过：本轮补 warm 选的是下一个账号。
        creates = [c for c in mgr.calls if c[0] == "create"]
        self.assertEqual(creates[0][1], "cozzy1147")

    def test_backoff_grows_and_caps(self):
        ctl = self.controller(FakeLeaseManager())
        delays = []
        for i in range(6):
            rows = [
                lease_row(
                    f"L{i}",
                    "cozzy1141",
                    "colab-b",
                    role=rot.ROLE_WARM,
                    status=rot.FAILED,
                    created=NOW - 30,
                    finished=NOW - 10,
                    started=None,
                )
            ]
            ctl.lease_manager.rows = rows
            ctl.tick(NOW + i * 1000)
            delays.append(self.state()["bringup_backoff"]["cozzy1141"]["until"] - (NOW + i * 1000))
        self.assertEqual(delays, [60.0, 120.0, 240.0, 480.0, 900.0, 900.0])

    def test_ready_clears_backoff(self):
        ctl = self.controller(FakeLeaseManager())
        ctl._backoff = {"cozzy1141": {"failures": 3, "until": NOW + 600, "last_lease": "L9"}}
        ctl.lease_manager.rows = [
            lease_row("L1", "primary", "colab-a"),
            lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_WARM),
        ]
        ctl.tick(NOW)
        self.assertNotIn("cozzy1141", self.state()["bringup_backoff"])

    def test_long_lived_lease_is_not_a_bringup_failure(self):
        # 活过交接期（>= lead_s）的租约死亡是正常回收，不算拉起失败。
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row(
                    "L2",
                    "cozzy1141",
                    "colab-b",
                    role=rot.ROLE_WARM,
                    status=rot.LOST,
                    created=NOW - 5 * HOUR,
                    finished=NOW - 10,
                ),
            ]
        )
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        self.assertEqual(self.state()["bringup_backoff"], {})


# ── 3b. 历史 lost warm 不得永久排除账号（ROOTFIX-L1FIX）────────────────────


class StaleWarmFailureExcludeTest(DualLeaseFixture):
    """租约存储保留全部历史 lost 行；无界排除会让 min_serving 补位死锁。"""

    def _stale_lost_warm(self, idx: int, slug: str, *, legacy: bool = False) -> dict:
        return lease_row(
            f"old-{idx}",
            slug,
            f"colab-{chr(ord('a') + idx)}",
            role=rot.ROLE_WARM,
            status=rot.LOST,
            created=NOW - 26 * HOUR,
            # legacy：finished 未回填的老记录，用 created 判断。
            finished=None if legacy else NOW - 25 * HOUR,
        )

    def test_stale_lost_warm_does_not_deadlock_min_serving(self):
        # 部署实测状态：1 条健康 active（可服务 1 < min_serving 3）+ 每个账号都有
        # 一条 25 小时前就结束的 lost warm 租约。无界排除时 6 个候选全部
        # 命中「当前 active，跳过」，只会报 min_serving_unmet。
        rows = [lease_row("L1", "primary", "colab-a")]
        rows += [
            self._stale_lost_warm(i, slug, legacy=(slug == "cozzy1178"))
            for i, slug in enumerate(SIX_ACCOUNTS)
        ]
        mgr = FakeLeaseManager(rows)
        ctl = self.controller(mgr)
        plan = ctl.tick(NOW)
        kinds = [getattr(a, "kind", "") for a in plan.actions]
        self.assertNotIn("min_serving_unmet", kinds)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1, "历史 lost warm 不该阻断常驻 warm 补位")
        self.assertEqual(creates[0].role, rot.ROLE_WARM)
        self.assertNotEqual(creates[0].account, "primary", "primary 还在跑 active")
        self.assertEqual(
            mgr.calls[0][:4], ("create", creates[0].account, creates[0].backend, "warm")
        )
        # 候选表不再是“全员跳过”：至少有一个 ok=True 的账号。
        self.assertTrue(any(row["ok"] for row in plan.candidates))

    def test_recently_lost_warm_still_backs_off(self):
        # 窗口内刚 lost 的 warm 账号仍要避开（防同一决策里重试撞 412）。
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row(
                    "L2",
                    "cozzy1141",
                    "colab-b",
                    role=rot.ROLE_WARM,
                    status=rot.LOST,
                    created=NOW - 40,
                    finished=NOW - 20,
                ),
            ]
        )
        ctl = self.controller(mgr)
        plan = ctl.tick(NOW)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual(len(creates), 1)
        self.assertNotEqual(creates[0].account, "cozzy1141")


# ── 4. 死亡事件 → 探活短路 ──────────────────────────────────────────────────


class ExecutorDeathEventTest(DualLeaseFixture):
    def _write_events(self, *events: dict) -> None:
        self.events_path.write_text("\n".join(json.dumps(e) for e in events) + "\n")

    def test_abnormal_death_event_short_circuits_probe(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self._write_events(
            {"name": "colab-a", "dead_at": NOW - 5, "reason": "tunnel reset", "uptime_s": 120.0}
        )
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)
        event = mgr.death_events[0]
        self.assertEqual(event["backend"], "colab-a")
        self.assertEqual(event["reason"], "tunnel reset")
        self.assertEqual(event["uptime_s"], 120.0)

    def test_planned_disconnect_is_ignored(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self._write_events(
            {"name": "colab-a", "dead_at": NOW - 5, "reason": "planned_stop_by_rotation"},
            {"name": "colab-b", "dead_at": NOW - 5, "reason": "graceful shutdown"},
        )
        ctl.tick(NOW)
        self.assertEqual(mgr.death_events, [])

    def test_old_events_are_not_replayed(self):
        # 游标丢失后重放历史行不能把健康租约误判成快死。
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self._write_events(
            {"name": "colab-a", "dead_at": NOW - 6 * HOUR, "reason": "tunnel reset"}
        )
        ctl.tick(NOW)
        self.assertEqual(mgr.death_events, [])

    def test_offset_persisted_so_events_consumed_once(self):
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        self._write_events(
            {"name": "colab-a", "dead_at": NOW - 5, "reason": "tunnel reset"}
        )
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)
        self.assertGreater(self.state()["executor_events"]["offset"], 0)
        # 新控制器（重启）读同一 offset：不重复消费。
        ctl2 = self.controller(mgr)
        ctl2.tick(NOW + 30)
        self.assertEqual(len(mgr.death_events), 1)
        # 追加新事件后只消费新的那一行。
        with self.events_path.open("a") as fh:
            fh.write(
                json.dumps({"name": "colab-b", "dead_at": NOW + 31, "reason": "tunnel reset"})
                + "\n"
            )
        ctl2.tick(NOW + 60)
        self.assertEqual([e["backend"] for e in mgr.death_events], ["colab-a", "colab-b"])

    def test_config_path_override(self):
        custom = self.dir / "elsewhere" / "death.jsonl"
        custom.parent.mkdir(parents=True, exist_ok=True)
        self.write_config(executor_events_path=str(custom))
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            account_map_path=self.account_map_path,
            accounts_provider=lambda: account_dicts(*SIX_ACCOUNTS),
            now=lambda: NOW,
        )
        self.assertEqual(ctl.executor_events_path(), custom)
        # 事件必须在控制器启动之后写入：启动前的历史行按设计不重放
        # （见 test_rotation_executor_events.NoReplayTest）。
        custom.write_text(
            json.dumps({"name": "colab-a", "dead_at": NOW - 5, "reason": "reset"}) + "\n"
        )
        ctl.tick(NOW)
        self.assertEqual(len(mgr.death_events), 1)


# ── 5. 预算预警 ─────────────────────────────────────────────────────────────


class BudgetWarningTest(DualLeaseFixture):
    def test_budget_warning_fires_once_per_crossing(self):
        self.write_config(
            budgets_enabled=True,  # 预算预警依赖预算字段生效（缺省 OFF）
            accounts={
                "primary": {"backend": "colab-a", "port": 19002, "budget": generous_budget()},
                "cozzy1141": {
                    "backend": "colab-b",
                    "port": 19003,
                    "budget": {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 4},
                },
            }
        )
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr, slugs=("primary", "cozzy1141"))
        ctl.tick(NOW)
        ctl._ledgers["cozzy1141"].record_start(NOW - 60)
        ctl._ledgers["cozzy1141"].record_start(NOW - 30)
        ctl._ledgers["cozzy1141"].record_start(NOW - 10)  # starts_24h=3 == cap-1
        ctl.tick(NOW + 1)
        alerts = [a for a in self.state()["alerts"] if a["kind"] == "budget_warning"]
        self.assertEqual(len(alerts), 1)
        self.assertIn("cozzy1141", alerts[0]["message"])
        # 阈值没回落，不重复发。
        ctl.tick(NOW + 30)
        alerts = [a for a in self.state()["alerts"] if a["kind"] == "budget_warning"]
        self.assertEqual(len(alerts), 1)

    def test_budget_warning_on_hours(self):
        self.write_config(
            budgets_enabled=True,
            accounts={
                "primary": {
                    "backend": "colab-a",
                    "port": 19002,
                    "budget": {"max_hours_24h": 4, "max_hours_7d": 40, "max_starts_24h": 10},
                },
            }
        )
        ctl = self.controller(FakeLeaseManager(), slugs=("primary",))
        ctl.tick(NOW)
        # 3.5h > 4h * 70% = 2.8h
        ctl._ledgers["primary"].record_runtime(NOW - 4 * HOUR, NOW - 0.5 * HOUR)
        ctl.tick(NOW + 1)
        alerts = [a for a in self.state()["alerts"] if a["kind"] == "budget_warning"]
        self.assertEqual(len(alerts), 1)
        self.assertIn("24h 用量", alerts[0]["message"])

    def test_no_warning_below_threshold(self):
        self.write_config(budgets_enabled=True)
        ctl = self.controller(FakeLeaseManager([lease_row("L1", "primary", "colab-a")]))
        ctl.tick(NOW)
        self.assertEqual(
            [a for a in self.state()["alerts"] if a["kind"] == "budget_warning"], []
        )


if __name__ == "__main__":
    unittest.main()
