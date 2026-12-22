#!/usr/bin/env python3
"""2026-12-20 bringup backoff counted 截断回归（隔离单测）。

不变式：同一 failed lease 只允许计一次 backoff；``_backoff_counted`` 超过
``MAX_BACKOFF_COUNTED`` 时，截断绝不能逐出仍在 leases 列表中的 lease id，
否则该 lease 每 tick 会被重复计数并续期 until。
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

NOW = 1_000_000.0
NINE_ACCOUNTS = (
    "primary",
    "cozzy1141",
    "cozzy1147",
    "cozzy1148",
    "cozzy1149",
    "cozzy1163",
    "cozzy1174",
    "cozzy1178",
    "cozzy1180",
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


def write_config(path: Path, *, slugs=NINE_ACCOUNTS, min_serving: int = 4) -> None:
    accounts = {}
    for i, slug in enumerate(slugs):
        accounts[slug] = {
            "backend": f"colab-{chr(ord('a') + i)}",
            "port": 19002 + i,
            "budget": {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10},
        }
    path.write_text(
        json.dumps(
            {
                "enabled": False,
                "lead_s": 3600,
                "window_s": 21600,
                "pool": {"min_serving": min_serving},
                "accounts": accounts,
            }
        )
    )


def lease_row(
    lid: str,
    account: str,
    backend: str,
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
        "name": backend,
        "status": status,
        "role": role,
        "created": created,
        "started": created if status not in (rot.FAILED, rot.LOST) else None,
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

    def create(self, account: str, *, name=None, role="active", ttl_s=None) -> dict:
        rec = lease_row(
            f"new-{len(self.rows)}",
            account,
            name or "colab-a",
            role=role,
            created=NOW,
            expires_at=NOW + (ttl_s or 0),
        )
        rec["started"] = NOW
        self.rows.append(rec)
        self.calls.append(("create", account, name, role, ttl_s))
        return dict(rec)

    def stop(self, lease_id: str, *, force_unassign=False, reason="rotation", **kw) -> dict:
        row = self._find(lease_id)
        row["status"] = "stopped"
        row["finished"] = NOW
        self.calls.append(("stop", lease_id, force_unassign, reason))
        return dict(row)

    def mark_draining(self, lease_id: str) -> dict:
        row = self._find(lease_id)
        row["draining"] = True
        row["draining_since"] = NOW
        return dict(row)

    def clear_draining(self, lease_id: str) -> dict:
        row = self._find(lease_id)
        row["draining"] = False
        row["draining_since"] = None
        return dict(row)

    def promote(self, lease_id: str) -> dict:
        row = self._find(lease_id)
        row["role"] = rot.ROLE_ACTIVE
        row["draining"] = False
        row["draining_since"] = None
        return dict(row)

    def ensure_lease_staging(self, lease_id: str) -> dict:
        return {"lease_id": lease_id, "ls_remote_rc": 0}

    def release_runtime(self, lease_id: str) -> dict:
        row = self._find(lease_id)
        row["unassigned"] = True
        return dict(row)

    def find_by_name(self, name: str):
        return None


class BringupBackoffCounted20261220Test(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.config_path = self.dir / "rotation.json"
        self.state_path = self.dir / "state" / "rotation.json"
        self.control_path = self.dir / "state" / "colab-proxy.json"
        self.status_path = self.dir / "state" / "colab-proxy-status.json"
        self.account_map_path = self.dir / "state" / "account-backends.json"
        write_config(self.config_path)

    def tearDown(self):
        logging_setup.reset("rotation")
        self._tmp.cleanup()

    def _controller(self, mgr, slugs=NINE_ACCOUNTS):
        return rc.RotationController(
            mgr,
            config_path=self.config_path,
            state_path=self.state_path,
            proxy_control_path=self.control_path,
            proxy_status_path=self.status_path,
            account_map_path=self.account_map_path,
            accounts_provider=lambda: account_dicts(*slugs),
            reachability_provider=lambda host, port: True,
            backend_load_provider=lambda: {},
            now=lambda: NOW,
        )

    def _write_state(self, doc: dict) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.write_text(json.dumps(doc))

    def _state(self) -> dict:
        return json.loads(self.state_path.read_text())

    def test_counted_over_cap_live_failed_lease_not_evicted_or_renewed(self):
        """FAIL_TO_PASS: counted>200 且早字典序 failed lease 仍在 leases 中。"""
        failed = lease_row(
            "A-failed",
            "primary",
            "colab-a",
            status=rot.FAILED,
            role=rot.ROLE_WARM,
            created=NOW - 100,
            started=None,
            finished=NOW - 5,
            error="bootstrap 失败：无 live kernel",
        )
        mgr = FakeLeaseManager([failed])
        counted = ["A-failed"] + [
            f"Z{i:04d}" for i in range(rc.MAX_BACKOFF_COUNTED + 5)
        ]
        self._write_state(
            {
                "bringup_backoff": {
                    "primary": {
                        "failures": 7,
                        "until": NOW + 600,
                        "last_lease": "A-failed",
                    }
                },
                "backoff_counted": counted,
            }
        )
        ctl = self._controller(mgr)
        ctl.tick(NOW)
        first_failures = ctl._backoff["primary"]["failures"]
        first_until = ctl._backoff["primary"]["until"]
        ctl.tick(NOW + 30)
        self.assertEqual(
            ctl._backoff["primary"]["failures"],
            7,
            f"同一 failed lease 被重复计数: first={first_failures}",
        )
        self.assertEqual(first_failures, 7)
        self.assertEqual(ctl._backoff["primary"]["until"], NOW + 600)
        self.assertEqual(first_until, NOW + 600)
        self.assertIn("A-failed", ctl._backoff_counted)
        self.assertIn("A-failed", self._state()["backoff_counted"])

    def test_new_failed_lease_still_counts_and_sets_until(self):
        """PASS_TO_PASS: 真正的新失败仍计 backoff 并设置 until。"""
        f1 = lease_row(
            "F1",
            "cozzy1141",
            "colab-b",
            status=rot.FAILED,
            role=rot.ROLE_WARM,
            created=NOW - 100,
            started=None,
            finished=NOW - 5,
            error="bootstrap 失败：无 live kernel",
        )
        mgr = FakeLeaseManager([f1])
        ctl = self._controller(mgr)
        ctl._update_bringup_backoff(NOW, ctl._lease_views([f1]))
        self.assertEqual(ctl._backoff["cozzy1141"]["failures"], 1)
        self.assertEqual(ctl._backoff["cozzy1141"]["until"], NOW + 60.0)

        f2 = lease_row(
            "F2",
            "cozzy1141",
            "colab-b",
            status=rot.FAILED,
            role=rot.ROLE_WARM,
            created=NOW + 10,
            started=None,
            finished=NOW + 20,
            error="bootstrap 失败：无 live kernel",
        )
        ctl._update_bringup_backoff(NOW + 30, ctl._lease_views([f2]))
        self.assertEqual(ctl._backoff["cozzy1141"]["failures"], 2)
        self.assertEqual(ctl._backoff["cozzy1141"]["until"], NOW + 30 + 120.0)

    def test_death_confirmed_escape_unchanged(self):
        """PASS_TO_PASS: death_confirmed 的 LOST 不走 bring-up failures。"""
        lost = lease_row(
            "L-dead",
            "cozzy1148",
            "colab-e",
            status=rot.LOST,
            role=rot.ROLE_WARM,
            created=NOW - 500,
            started=NOW - 500,
            finished=NOW - 10,
            death_confirmed=True,
        )
        ctl = self._controller(FakeLeaseManager([lost]))
        ctl._update_bringup_backoff(NOW, ctl._lease_views([lost]))
        self.assertNotIn("cozzy1148", ctl._backoff)
        self.assertIn("cozzy1148", ctl._death_backoff)
        self.assertEqual(
            ctl._death_backoff["cozzy1148"]["until"],
            NOW + rot.short_lived_backoff(1),
        )

    def test_min_serving_gap_dry_run_picks_non_backoff_accounts(self):
        """PASS_TO_PASS: min_serving 缺口补位逻辑不变，只选退避外账号。"""
        mgr = FakeLeaseManager(
            [
                lease_row("L1", "primary", "colab-a"),
                lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_WARM),
            ]
        )
        locked = ("cozzy1147", "cozzy1149", "cozzy1163", "cozzy1174", "cozzy1178")
        backoff = {
            slug: {
                "failures": 825 + i,
                "until": NOW + 600,
                "last_lease": f"old-{slug}",
            }
            for i, slug in enumerate(locked)
        }
        self._write_state({"bringup_backoff": backoff})
        ctl = self._controller(mgr)
        plan = ctl.tick(NOW)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertTrue(creates, plan.actions)
        self.assertTrue(
            {a.account for a in creates} <= {"cozzy1148", "cozzy1180"}, plan.actions
        )
        self.assertFalse({a.account for a in creates} & set(locked), plan.actions)
        self.assertEqual(ctl._last_plan["pool_state"]["gap"], 2)
        self.assertEqual(ctl._backoff["cozzy1147"]["failures"], 825)
        self.assertEqual(ctl._backoff["cozzy1147"]["until"], NOW + 600)

    def test_locked_account_natural_recovery_after_until_expiry(self):
        """存量 locked 账号不手工清状态：until 最多 900s 到期后自然可补位。"""
        write_config(self.config_path, slugs=("primary", "cozzy1141"), min_serving=1)
        mgr = FakeLeaseManager(
            [
                lease_row(
                    "A-failed",
                    "primary",
                    "colab-a",
                    status=rot.FAILED,
                    role=rot.ROLE_WARM,
                    created=NOW - 100,
                    started=None,
                    finished=NOW - 5,
                ),
                lease_row(
                    "B-failed",
                    "cozzy1141",
                    "colab-b",
                    status=rot.FAILED,
                    role=rot.ROLE_WARM,
                    created=NOW - 100,
                    started=None,
                    finished=NOW - 5,
                ),
            ]
        )
        self._write_state(
            {
                "backoff_counted": ["A-failed", "B-failed"],
                "bringup_backoff": {
                    "primary": {
                        "failures": 5495,
                        "until": NOW + 900,
                        "last_lease": "A-failed",
                    },
                    "cozzy1141": {
                        "failures": 825,
                        "until": NOW + 1800,
                        "last_lease": "B-failed",
                    },
                },
            }
        )
        ctl = self._controller(mgr, slugs=("primary", "cozzy1141"))
        plan = ctl.tick(NOW)
        self.assertFalse([a for a in plan.actions if isinstance(a, rot.CreateLease)])
        self.assertEqual(ctl._backoff["primary"]["failures"], 5495)
        self.assertEqual(ctl._backoff["primary"]["until"], NOW + 900)

        # until 到期后（修复前会被每 tick 续期而永不到期）自然恢复可选。
        ctl.now = lambda: NOW + 901
        plan = ctl.tick(NOW + 901)
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        self.assertEqual([a.account for a in creates], ["primary"], plan.actions)

    def test_active_serving_lease_wins_regardless_of_lease_order(self):
        """同账号 ACTIVE serving + 历史 failed：退避结果不随列表顺序变化。"""
        active = lease_row("L-active", "cozzy1141", "colab-b")
        failed = lease_row(
            "L-failed",
            "cozzy1141",
            "colab-b",
            status=rot.FAILED,
            role=rot.ROLE_WARM,
            created=NOW - 100,
            started=None,
            finished=NOW - 5,
            error="bootstrap 失败",
        )
        for order in ((active, failed), (failed, active)):
            with self.subTest(order=[row["id"] for row in order]):
                ctl = self._controller(FakeLeaseManager(list(order)))
                ctl._update_bringup_backoff(NOW, ctl._lease_views(list(order)))
                self.assertNotIn("cozzy1141", ctl._backoff)
                self.assertNotIn("L-failed", ctl._backoff_counted)


if __name__ == "__main__":
    unittest.main()
