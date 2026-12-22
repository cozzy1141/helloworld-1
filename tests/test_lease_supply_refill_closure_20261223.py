#!/usr/bin/env python3
"""补台闭环 checkpoint：水位采样 → 补台触发 → 失败退避（fail-first）。

三个面各有一条夹具：

1. ``test_relay_agents_false_lowers_water_level_and_triggers_refill``：
   水位采样必须同时看 relay agents 证据。租约 ACTIVE 且 /v1/health 可达，
   但 relay 明确没有该 backend 的执行端（``connected=False``）时，不能算
   serviceable；否则台数已经掉了，rotation 仍认为池子是满的，永不补台。
2. ``test_create_failure_starts_bringup_backoff``：
   ``manager.create`` 抛错时没有租约行可让下一 tick 的
   ``_update_bringup_backoff`` 计数，失败退避必须当场接线，否则每 tick
   重撞同一账号。
3. ``test_backoff_blocks_next_refill_attempt``：
   退避落盘后下一 tick 不得再对同一账号发起创建。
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

NOW = 4_000_000.0
BUDGET = {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10}
SLUGS = ("a", "b", "c")


def lease_row(
    lid: str,
    account: str,
    backend: str,
    *,
    status: str = rot.ACTIVE,
    role: str = rot.ROLE_ACTIVE,
    started: float = NOW - 60,
) -> dict:
    return {
        "id": lid,
        "account": account,
        "name": backend,
        "status": status,
        "role": role,
        "created": started,
        "started": started,
        "expires_at": NOW + 6 * 3600,
        "draining": False,
        "draining_since": None,
        "finished": None,
        "unassigned": False,
        "probe_failures": 0,
        "degraded": False,
    }


class FakeMgr:
    def __init__(self, rows=None, *, create_error: Exception | None = None) -> None:
        self.rows = [dict(r) for r in (rows or [])]
        self.create_error = create_error
        self.create_calls: list[tuple[str, str, str]] = []

    def list(self):
        return [dict(r) for r in self.rows]

    def create(self, account: str, *, name=None, role="active", ttl_s=None) -> dict:
        backend = name or "colab-a"
        self.create_calls.append((account, backend, role))
        if self.create_error is not None:
            raise self.create_error
        rec = lease_row(
            f"new-{len(self.rows)}", account, backend, role=role, started=NOW
        )
        rec["expires_at"] = NOW + (ttl_s or 6 * 3600)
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


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.config_path = self.root / "rotation.json"
        self.state_path = self.root / "state" / "rotation.json"
        self.relay_status_path = self.root / "state" / "relay-status.json"
        self.policy_dir = self.root / "policy"
        self.policy_dir.mkdir()
        self.write_config(SLUGS)

    def tearDown(self) -> None:
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def write_config(self, slugs) -> None:
        self.config_path.write_text(
            json.dumps(
                {
                    "enabled": True,
                    "lead_s": 3600,
                    "window_s": 21600,
                    "stagger_s": 1800,
                    "max_creates_per_hour": 8,
                    "pool": {"min_serving": 2},
                    "accounts": {
                        slug: {
                            "backend": f"colab-{slug}",
                            "port": 19000 + i,
                            "budget": BUDGET,
                        }
                        for i, slug in enumerate(slugs)
                    },
                }
            )
        )

    def account_rows(self, slugs=SLUGS):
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

    def write_relay_status(self, agents: list[dict]) -> None:
        self.relay_status_path.parent.mkdir(parents=True, exist_ok=True)
        self.relay_status_path.write_text(
            json.dumps(
                {
                    "updated": NOW,
                    "groups": [
                        {
                            "backend_states": [
                                {"name": "colab-a", "addr": "127.0.0.1:18881", "listen": True},
                                {"name": "colab-b", "addr": "127.0.0.1:18882", "listen": True},
                            ],
                            "agents": agents,
                        }
                    ],
                }
            )
        )

    def controller(self, mgr: FakeMgr, slugs=SLUGS) -> rc.RotationController:
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.root / "state" / "colab-proxy.json",
            proxy_status_path=self.root / "state" / "colab-proxy-status.json",
            account_map_path=self.root / "state" / "account-backends.json",
            relay_status_path=self.relay_status_path,
            relay_policy_dir=self.policy_dir,
            relay_policy_src_dir=ROOT / "harness" / "relay-backends",
            accounts_provider=lambda: self.account_rows(slugs),
            reachability_provider=lambda host, port: True,
            backend_load_provider=lambda: {},
            now=lambda: NOW,
        )


class WaterLevelTest(Base):
    def test_relay_agents_false_lowers_water_level_and_triggers_refill(self):
        # /v1/health 可达，但 relay agents 明确只有 colab-a：colab-b 不服务。
        self.write_relay_status([{"backend": "colab-a", "name": "pi"}])
        mgr = FakeMgr(
            [
                lease_row("L1", "a", "colab-a", role=rot.ROLE_ACTIVE),
                lease_row("L2", "b", "colab-b", role=rot.ROLE_WARM),
            ]
        )
        ctl = self.controller(mgr)
        plan = ctl.tick(NOW)
        self.assertEqual(
            len(mgr.create_calls),
            1,
            f"relay agents=False 必须让水位降到 floor 以下并补台：{plan.reason}",
        )
        self.assertEqual(mgr.create_calls[0][2], rot.ROLE_POOL)
        ps = json.loads(self.state_path.read_text())["last_plan"]["pool_state"]
        self.assertEqual(ps["serviceable"], 1, ps)
        self.assertEqual(ps["unreachable"], 1, ps)
        self.assertEqual(ps["gap"], 1, ps)

    def test_relay_unknown_does_not_lower_water_level(self):
        # 没有 agents 字段 = 未知，不能据此把台判死（fail-safe）。
        self.relay_status_path.parent.mkdir(parents=True, exist_ok=True)
        self.relay_status_path.write_text(
            json.dumps(
                {
                    "updated": NOW,
                    "groups": [
                        {
                            "backend_states": [
                                {"name": "colab-a", "addr": "127.0.0.1:18881", "listen": True},
                                {"name": "colab-b", "addr": "127.0.0.1:18882", "listen": True},
                            ]
                        }
                    ],
                }
            )
        )
        mgr = FakeMgr(
            [
                lease_row("L1", "a", "colab-a", role=rot.ROLE_ACTIVE),
                lease_row("L2", "b", "colab-b", role=rot.ROLE_WARM),
            ]
        )
        ctl = self.controller(mgr)
        ctl.tick(NOW)
        self.assertEqual(mgr.create_calls, [])
        ps = json.loads(self.state_path.read_text())["last_plan"]["pool_state"]
        self.assertEqual(ps["serviceable"], 2, ps)


class CreateFailureBackoffTest(Base):
    def test_create_failure_starts_bringup_backoff(self):
        mgr = FakeMgr([], create_error=RuntimeError("relay create exploded"))
        ctl = self.controller(mgr, slugs=("a",))
        ctl.tick(NOW)
        self.assertEqual(len(mgr.create_calls), 1)
        entry = ctl._backoff.get("a")
        self.assertIsNotNone(entry, "create 抛错必须当场记 bring-up 退避")
        self.assertEqual(entry["failures"], 1)
        self.assertGreaterEqual(entry["until"], NOW + 60.0)
        persisted = json.loads(self.state_path.read_text())
        self.assertIn("a", persisted.get("bringup_backoff") or {})

    def test_backoff_blocks_next_refill_attempt(self):
        mgr = FakeMgr([], create_error=RuntimeError("relay create exploded"))
        ctl = self.controller(mgr, slugs=("a",))
        ctl.tick(NOW)
        ctl.tick(NOW + 1)
        self.assertEqual(
            len(mgr.create_calls),
            1,
            "退避中的账号不得在下一 tick 立刻重撞",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
