#!/usr/bin/env python3
"""ROOTFIX-L2FIX2：serviceable 只计可达租约 + 端口迁移必须探活通过 + 告警限频。

L5R2（conv 1849）实测：
* ``rotation.json`` 的 ``capacity.serviceable=4``，而 ``weight_inputs.colab-a``
  是 ``{"weight": 0.0, "unreachable": true}``——旧口径只看 ``status=active``，
  不可达租约仍被算作可服务，于是 ``min_serving`` 永远“满足”，不再补位。
* primary 端口迁移 ``account_migrations.primary.state=done``、``activated_at``
  已记，但 19006 从未监听（``ECONNREFUSED(111)`` 17 分钟以上）：迁移只翻配置，
  没有任何监听校验，relay 策略仍指向旧端口。
* 同一根因的 ``successor_failed`` 约每 30s 追加一条（17 分钟 52 条）：旧去重
  只跟“上一条”比，中间插入别的告警就会无限刷。

全部离线：假租约管理器 + 可注入的探活结果，不碰网络。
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
import relay_policy  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402

NOW = 3_000_000.0
HOUR = 3600.0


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
        return {"id": "x", "probe_failures": 3}


class ReachabilityFixture(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        self.policy_dir = self.dir / "policies"
        self.policy_dir.mkdir()
        self.clock = [NOW]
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

    def controller(self, mgr, *, slugs=("primary", "cozzy1141", "cozzy1147"), **kw):
        kw.setdefault("reachability_provider", lambda host, port: True)
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            account_map_path=self.account_map_path,
            accounts_provider=lambda: account_dicts(*slugs),
            now=lambda: self.clock[0],
            relay_policy_dir=self.policy_dir,
            **kw,
        )

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())

    def mapping(self) -> dict:
        return json.loads(self.account_map_path.read_text())

    def alerts(self, kind: str) -> list[dict]:
        return [a for a in self.state().get("alerts") or [] if a.get("kind") == kind]


# ── 1. serviceable 只计可达租约 ─────────────────────────────────────────────


class ServiceableReachabilityTest(ReachabilityFixture):
    def test_unreachable_active_not_counted_and_triggers_top_up(self):
        """(a) status=active 但探活失败 → 不计入 serviceable，且当 tick 补位。"""
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr, reachability_provider=lambda host, port: port != 19002)
        plan = ctl.tick(NOW)
        state = self.state()
        self.assertEqual(state["capacity"]["serviceable"], 0, "不可达租约不能计入 serviceable")
        self.assertIn("colab-a", state["capacity"]["unreachable"])
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertTrue(creates, "可达数 < min_serving 必须补位")
        self.assertEqual(
            [a.account for a in creates], ["cozzy1141"], "补位要换账号（primary 仍 holding）"
        )
        self.assertTrue(self.alerts("lease_unreachable"), "不可达要留下告警")

    def test_reachable_leases_still_counted(self):
        """(d) 正常可达租约计数不回归：active + warm 都可达 → 不再补。"""
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_WARM),
            ]
        )
        ctl = self.controller(mgr)
        plan = ctl.tick(NOW)
        state = self.state()
        self.assertEqual(state["capacity"]["serviceable"], 2)
        self.assertEqual(state["capacity"]["unreachable"], [])
        self.assertFalse(
            [a for a in plan.actions if isinstance(a, rot.CreateLease)], "已满足下限，不该补位"
        )

    def test_backend_load_signal_shares_unreachable_verdict(self):
        """与 weight_inputs 同源：负载快照判不可达的后端也不计入 serviceable。"""
        pool = {"enabled": True}
        self.write_config(pool=pool)
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(
            mgr,
            reachability_provider=None,
            backend_load_provider=lambda: {"colab-a": {"source": "proxy"}},
        )
        ctl.tick(NOW)
        state = self.state()
        self.assertEqual(state["capacity"]["serviceable"], 0)
        self.assertIn("colab-a", state["capacity"]["unreachable"])
        # 权重口径同样判不可达，两个字段不能相互矛盾（L5 按此验收）。
        weight, inputs = ctl._dynamic_weight({"source": "proxy"})
        self.assertEqual(weight, 0.0)
        self.assertTrue(inputs.get("unreachable"), "动态权重必须同样判不可达")


# ── 2. primary 端口迁移：探活通过才算 done ──────────────────────────────────


class MigrationVerificationTest(ReachabilityFixture):
    def setUp(self):
        super().setUp()
        self.write_config(
            accounts={
                "primary": {
                    "backend": "colab-a",
                    "port": 19002,
                    "budget": generous_budget(),
                }
            }
        )
        self.probe_ok = [False]

    def provider(self, host: str, port: int) -> bool:
        return bool(self.probe_ok[0])

    def test_migration_not_done_when_port_not_listening(self):
        """(b) 探活失败 → 迁移不记 done（记 verifying + 告警 + 保留旧端口）。"""
        mgr = FakeLeaseManager()
        ctl = self.controller(mgr, slugs=("primary",), reachability_provider=self.provider)
        ctl.tick(NOW)
        migration = self.mapping()["migrations"]["primary"]
        self.assertEqual(migration["state"], "verifying")
        self.assertEqual(int(migration["attempts"]), 1)
        # colab-a..d 已占 19002-19005，首个空闲端口是 19006（与 L5R2 现场一致）。
        self.assertEqual(migration["to_port"], 19006, "19002 保留给通用 colab")
        # 未验证通过前不切端口：占位仍在旧端口，serviceable 不会凭空多一条。
        self.assertEqual(ctl.account_configs["primary"].port, 19002)
        self.assertTrue(self.alerts("primary_port_migration_unverified"))
        # 但 relay 策略必须已经写到目标端口，否则对端永远不会监听（L5R2 根因）。
        policy = json.loads((self.policy_dir / "colab-a.json").read_text())
        self.assertEqual(policy["listen"]["backend"], 19006)
        self.assertEqual(policy["name"], "colab-a")

    def test_migration_done_only_after_probe_passes(self):
        mgr = FakeLeaseManager()
        ctl = self.controller(mgr, slugs=("primary",), reachability_provider=self.provider)
        ctl.tick(NOW)
        self.assertEqual(self.mapping()["migrations"]["primary"]["state"], "verifying")

        # 端口真的起来了（探活通过）→ 下一次重试才记 done 并切端口。
        # 中间必须出现“primary 没有 holding 租约”的窗口（换租约前），
        # 否则迁移不会在有人正用旧端口时强行切走。
        mgr.rows.clear()
        self.probe_ok[0] = True
        self.clock[0] = NOW + rc.MIGRATION_RETRY_S + 1
        ctl.tick(self.clock[0])
        migration = self.mapping()["migrations"]["primary"]
        self.assertEqual(migration["state"], "done")
        self.assertEqual(int(migration["attempts"]), 2)
        self.assertEqual(ctl.account_configs["primary"].port, 19006)
        self.assertEqual(ctl.proxy_upstreams()["colab-a"], ("127.0.0.1", 19006))
        self.assertTrue(self.alerts("primary_port_migrated"))


# ── 3. 同因告警去重/限频 ────────────────────────────────────────────────────


class SuccessorAlertRateLimitTest(ReachabilityFixture):
    def test_repeated_successor_failed_is_rate_limited(self):
        """(c) 每次补位都换租约 id，但同一根因不能每 tick 刷一条。"""
        mgr = FakeLeaseManager([lease_row("L1", "primary", "colab-a")])
        ctl = self.controller(mgr)
        for i in range(4):
            # 每轮都有新的 warm 失败记录（id 不同，message 也不同）。
            mgr.rows.append(
                lease_row(
                    f"W{i}",
                    "cozzy1141",
                    "colab-b",
                    role=rot.ROLE_WARM,
                    status=rot.LOST,
                    created=NOW - 120 + i,
                    finished=NOW - 60 + i,
                )
            )
            ctl.tick(NOW + i * 30)
        self.assertEqual(len(self.alerts("successor_failed")), 1, "同因重复告警只留第一条")

        # 窗口过后（或状态变化）允许再报一条，不会永久静音。
        self.clock[0] = NOW + rc.ALERT_REPEAT_WINDOW_S + 30
        ctl.tick(self.clock[0])
        self.assertEqual(len(self.alerts("successor_failed")), 2)

    def test_same_lost_warm_alerted_once_even_after_repeat_window(self):
        """plan 每 tick 都产出同一条 lost warm 告警，但同一租约只应落一条。"""
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row(
                    "W-dead",
                    "cozzy1141",
                    "colab-b",
                    role=rot.ROLE_WARM,
                    status=rot.LOST,
                    created=NOW - 200,
                    finished=NOW - 100,
                ),
            ]
        )
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        self.assertEqual(len(self.alerts("successor_failed")), 1)
        self.clock[0] = NOW + rc.ALERT_REPEAT_WINDOW_S + 30
        ctl.tick(self.clock[0])
        self.assertEqual(
            len(self.alerts("successor_failed")), 1, "同一 lost 租约不得跨窗口重报"
        )

    def test_alert_window_cleared_after_successful_promote(self):
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a", draining=True, draining_since=NOW - 10),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_WARM),
                lease_row(
                    "W1",
                    "cozzy1147",
                    "colab-c",
                    role=rot.ROLE_WARM,
                    status=rot.LOST,
                    created=NOW - 90,
                    finished=NOW - 30,
                ),
            ]
        )
        # 旧 active 还有 1 个会话：先报 successor_failed、不交接。
        ctl = self.controller(mgr, session_count_provider=lambda account, backend: 1)
        ctl.tick(NOW)
        self.assertIn("successor_failed", self.state().get("alert_repeat") or {})

        # 会话排空 → 交接完成（Promote）= 状态变化，限频游标必须清掉。
        ctl2 = self.controller(mgr, session_count_provider=lambda account, backend: 0)
        ctl2.tick(NOW + 1)
        self.assertIn("promote", [c[0] for c in mgr.calls])
        self.assertNotIn("successor_failed", self.state().get("alert_repeat") or {})


# ── 4. relay 策略与映射端口对齐 ─────────────────────────────────────────────


class RelayPolicyReconcileTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.policy_dir = self.dir / "policies"
        self.policy_dir.mkdir()
        self.src_dir = self.dir / "src"
        self.src_dir.mkdir()
        for name, port in (("colab-a", 19002), ("colab-b", 19003)):
            doc = {
                "version": 1,
                "name": name,
                "kind": "colab",
                "tunnel": "wss://example/v1/tunnel/register",
                "token_file": "~/.config/bridge/colab.token",
                "lease_file": "~/.config/bridge/colab-lease.json",
                "listen": {"backend": port, "relay": 18881},
            }
            (self.src_dir / f"{name}.json").write_text(json.dumps(doc))
        (self.policy_dir / "agent.json").write_text(json.dumps({"name": "agent"}))

    def tearDown(self):
        self._tmp.cleanup()

    def test_mapping_port_overrides_stale_policy(self):
        mapping = {
            "accounts": {"cozzy1141": {"backend": "colab-b", "port": 19009}},
            "migrations": {
                "primary": {
                    "backend": "colab-a",
                    "from_port": 19002,
                    "to_port": 19006,
                    "state": "verifying",
                }
            },
        }
        summary = relay_policy.reconcile(self.policy_dir, self.src_dir, mapping)
        self.assertEqual(
            json.loads((self.policy_dir / "colab-a.json").read_text())["listen"]["backend"], 19006
        )
        self.assertEqual(
            json.loads((self.policy_dir / "colab-b.json").read_text())["listen"]["backend"], 19009
        )
        # 不认识的策略文件不许动。
        self.assertEqual(
            json.loads((self.policy_dir / "agent.json").read_text()), {"name": "agent"}
        )
        self.assertEqual(summary["written"], ["colab-a.json", "colab-b.json"])

        # 幂等：端口已对齐时不重复写（避免每分钟刷 mtime / 触发 relay 重载）。
        again = relay_policy.reconcile(self.policy_dir, self.src_dir, mapping)
        self.assertEqual(again["written"], [])

    def test_missing_backend_policy_is_materialized(self):
        mapping = {
            "accounts": {"cozzy1178": {"backend": "colab-g", "port": 19010}},
            "migrations": {},
        }
        relay_policy.reconcile(self.policy_dir, self.src_dir, mapping)
        doc = json.loads((self.policy_dir / "colab-g.json").read_text())
        self.assertEqual(doc["name"], "colab-g")
        self.assertEqual(doc["listen"]["backend"], 19010)
        self.assertEqual(doc["listen"]["relay"], 18881)
        self.assertEqual(doc["token_file"], "~/.config/bridge/colab.token")

    def test_template_port_collision_is_bumped(self):
        """模板端口与迁移目标撞车 → 模板那个顺移，绝不让 relay 因端口冲突
        跳过迁移目标（L5R2 的“迁移 done 但端口没监听”就是这么放大的）。"""
        mapping = {
            "accounts": {},
            "migrations": {
                "primary": {
                    "backend": "colab-a",
                    "from_port": 19002,
                    "to_port": 19003,
                    "state": "verifying",
                }
            },
        }
        summary = relay_policy.reconcile(self.policy_dir, self.src_dir, mapping)
        self.assertEqual(
            json.loads((self.policy_dir / "colab-a.json").read_text())["listen"]["backend"],
            19003,
        )
        self.assertEqual(
            json.loads((self.policy_dir / "colab-b.json").read_text())["listen"]["backend"],
            19004,
            "模板 colab-b 原本占 19003，撞车后必须顺移到 19004",
        )
        self.assertEqual(summary["bumped"], ["colab-b"])


if __name__ == "__main__":
    unittest.main()
