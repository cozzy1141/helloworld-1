#!/usr/bin/env python3
"""COLAB-SUPPLY-THIN2 根因回归：台数变薄必须补台，补台必须真的注册。

两个失败 fixture（修复前必须失败）：
1. thinning_replenishes_capacity：2/4 可服务、warm 错峰等待还剩 438s 时，
   低于 min_serving 必须先补缺口，不能被错峰挡死；
2. replenish_registers_before_create：CreateLease 拉起自动映射的新 backend
   （如 colab-e/19006）前必须把 relay 策略写到该监听端口，否则执行端连上
   却永远不会在 relay 注册，探活失败、serviceable 长不满；
3. ready_lease_clears_stale_cooldown：READY 是账号可用实证，必须清掉
   scheduler 持久化的旧冷却/连续失败，否则换号补位被旧冷却挡住。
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
import scheduler as sch  # noqa: E402

NOW = 4_000_000.0
BUDGET = {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10}


def lease_row(
    lid: str,
    account: str,
    backend: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    started: float = NOW - 60,
    expires_at: float | None = None,
) -> dict:
    return {
        "id": lid,
        "account": account,
        "name": backend,
        "status": status,
        "role": role,
        "created": started,
        "started": started if status not in (rot.FAILED, rot.LOST) else None,
        "expires_at": expires_at if expires_at is not None else NOW + 6 * 3600,
        "draining": False,
        "draining_since": None,
        "finished": None,
        "unassigned": False,
        "probe_failures": 0,
        "degraded": False,
    }


class FakeLeaseManager:
    def __init__(self, rows=None, *, store=None) -> None:
        self.rows = [dict(r) for r in (rows or [])]
        self.calls: list[tuple] = []
        self.store = store
        self.rotation_managed = False
        self.policy_seen_at_create: dict[str, bool] = {}

    def list(self):
        return [dict(r) for r in self.rows]

    def create(self, account: str, *, name=None, role="active", ttl_s=None) -> dict:
        backend = name or "colab-a"
        self.calls.append(("create", account, backend, role))
        rec = lease_row(
            f"new-{len(self.rows)}",
            account,
            backend,
            role=role,
            started=NOW,
            expires_at=NOW + (ttl_s or 6 * 3600),
        )
        self.rows.append(rec)
        return dict(rec)

    def find_by_name(self, name: str):
        for row in self.rows:
            if row.get("name") == name:
                return dict(row)
        return None

    def stop(self, lease_id: str, **kw):
        for row in self.rows:
            if row["id"] == lease_id:
                row["status"] = rot.STOPPED
                return dict(row)
        raise KeyError(lease_id)


class StaggerThinTest(unittest.TestCase):
    """Fixture (a): 台数变薄（2/4）不补台。"""

    def test_thinning_replenishes_capacity(self):
        accounts = [
            rot.AccountView(
                slug=f"acct{i}",
                backend=f"colab-{chr(ord('a') + i)}",
                budget=rot.Budget(24.0, 168.0, 10),
            )
            for i in range(8)
        ]
        cfg = rot.RotationConfig(
            enabled=True,
            lead_s=3600.0,
            window_s=21600.0,
            pool=rot.PoolConfig(min_serving=4),
            stagger_s=1800.0,
        )
        leases = [
            rot.LeaseView(
                id="L1", account="acct0", name="colab-a",
                status=rot.ACTIVE, role=rot.ROLE_ACTIVE,
                created=NOW - 1362, started=NOW - 1362,
                expires_at=NOW + 6 * 3600,
            ),
            rot.LeaseView(
                id="L2", account="acct1", name="colab-b",
                status=rot.ACTIVE, role=rot.ROLE_POOL,
                created=NOW - 1362, started=NOW - 1362,
                expires_at=NOW + 6 * 3600,
            ),
        ]
        plan = rot.plan(NOW, cfg, accounts, leases)
        self.assertEqual(plan.pool_state["serviceable"], 2)
        self.assertEqual(plan.pool_state["min_serving"], 4)
        self.assertEqual(plan.pool_state["gap"], 2)
        self.assertAlmostEqual(plan.pool_state.get("stagger_wait_s"), 438.0)
        self.assertNotEqual(plan.pool_state.get("top_up_blocked"), "stagger")
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual([c.role for c in creates], [rot.ROLE_WARM])


class ReplenishRegistrationTest(unittest.TestCase):
    """Fixture (b): 补台执行了但 relay 不注册（策略没写/写晚）。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        self.relay_status_path = self.dir / "state" / "relay-status.json"
        self.policy_dir = self.dir / "policy"
        self.policy_dir.mkdir()
        self.config_path.write_text(json.dumps({
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "pool": {"min_serving": 1},
            "accounts": {
                "cozzy1178": {"backend": "colab-e", "port": 19006, "budget": BUDGET},
            },
        }))

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def test_replenish_registers_before_create(self):
        mgr = FakeLeaseManager()
        original_create = mgr.create

        def checking_create(account, *, name=None, role="active", ttl_s=None):
            backend = name or "colab-a"
            policy_path = self.policy_dir / f"{backend}.json"
            mgr.policy_seen_at_create[backend] = policy_path.exists()
            return original_create(account, name=name, role=role, ttl_s=ttl_s)

        mgr.create = checking_create  # type: ignore[method-assign]
        ctl = rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            account_map_path=self.account_map_path,
            relay_status_path=self.relay_status_path,
            relay_policy_dir=self.policy_dir,
            relay_policy_src_dir=ROOT / "harness" / "relay-backends",
            reachability_provider=lambda host, port: True,
            accounts_provider=lambda: [{
                "slug": "cozzy1178",
                "enabled": True,
                "cooldown_until": 0.0,
                "consecutive_failures": 0,
                "last_used": None,
            }],
            now=lambda: NOW,
        )
        ctl.tick(NOW)
        self.assertTrue(mgr.calls, "empty pool must create a lease")
        backend = mgr.calls[0][2]
        self.assertEqual(backend, "colab-e")
        self.assertTrue(
            mgr.policy_seen_at_create.get(backend),
            "relay policy must exist before manager.create launches executor",
        )
        policy = json.loads((self.policy_dir / f"{backend}.json").read_text())
        self.assertEqual(policy["name"], "colab-e")
        self.assertEqual(policy["listen"]["backend"], 19006)


class CooldownProofTest(unittest.TestCase):
    """账号冷却：READY lease 必须清掉持久化的旧 cooldown。"""

    def test_ready_lease_clears_stale_cooldown(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = sch.StateStore(root / "sched-state.json")
            store.upsert(sch.Account(
                slug="cozzy1141",
                cooldown_until=NOW + 600,
                consecutive_failures=5,
            ))
            mgr = FakeLeaseManager(
                [lease_row("L1", "cozzy1141", "colab-b")],
                store=store,
            )
            config_path = root / "rotation.json"
            config_path.write_text(json.dumps({
                "enabled": True,
                "lead_s": 3600,
                "window_s": 21600,
                "pool": {"min_serving": 1},
                "accounts": {
                    "cozzy1141": {"backend": "colab-b", "port": 19003, "budget": BUDGET},
                },
            }))
            ctl = rc.RotationController(
                mgr,
                config_path=config_path,
                state_path=root / "state" / "rotation.json",
                proxy_control_path=root / "state" / "colab-proxy.json",
                proxy_status_path=root / "state" / "colab-proxy-status.json",
                account_map_path=root / "state" / "account-backends.json",
                relay_status_path=root / "state" / "relay-status.json",
                reachability_provider=lambda host, port: True,
                accounts_provider=lambda: [{
                    "slug": "cozzy1141",
                    "enabled": True,
                    "cooldown_until": NOW + 600,
                    "consecutive_failures": 5,
                    "last_used": None,
                }],
                now=lambda: NOW,
            )
            ctl.tick(NOW)
            acc = store.get("cozzy1141")
            self.assertEqual(acc.cooldown_until, 0.0)
            self.assertEqual(acc.consecutive_failures, 0)
            logging_setup.reset("rotation")

    def test_corrupt_cooldown_fields_do_not_crash_tick(self):
        """坏 cooldown/失败计数字段：READY 时清零重写，不抛异常。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "sched-state.json"
            state_path.write_text(json.dumps({
                "version": 1,
                "accounts": {
                    "cozzy1141": {
                        "slug": "cozzy1141",
                        "cooldown_until": "soon",
                        "consecutive_failures": "many",
                    }
                },
                "jobs": [],
                "leases": {},
            }))
            store = sch.StateStore(state_path)
            mgr = FakeLeaseManager(
                [lease_row("L1", "cozzy1141", "colab-b")],
                store=store,
            )
            config_path = root / "rotation.json"
            config_path.write_text(json.dumps({
                "enabled": True,
                "lead_s": 3600,
                "window_s": 21600,
                "pool": {"min_serving": 1},
                "accounts": {
                    "cozzy1141": {"backend": "colab-b", "port": 19003, "budget": BUDGET},
                },
            }))
            ctl = rc.RotationController(
                mgr,
                config_path=config_path,
                state_path=root / "state" / "rotation.json",
                proxy_control_path=root / "state" / "colab-proxy.json",
                proxy_status_path=root / "state" / "colab-proxy-status.json",
                account_map_path=root / "state" / "account-backends.json",
                relay_status_path=root / "state" / "relay-status.json",
                reachability_provider=lambda host, port: True,
                accounts_provider=lambda: [{
                    "slug": "cozzy1141",
                    "enabled": True,
                    "cooldown_until": "soon",
                    "consecutive_failures": "many",
                    "last_used": None,
                }],
                now=lambda: NOW,
            )
            ctl.tick(NOW)
            acc = store.get("cozzy1141")
            self.assertEqual(acc.cooldown_until, 0.0)
            self.assertEqual(acc.consecutive_failures, 0)
            logging_setup.reset("rotation")


if __name__ == "__main__":
    unittest.main(verbosity=2)
