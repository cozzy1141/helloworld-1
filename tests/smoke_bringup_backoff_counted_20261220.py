#!/usr/bin/env python3
"""Smoke: 真跑 RotationController.tick（dry-run）跑 2026-12-20 合成快照。

合成 state/rotation/leases 快照：200 条 leases、backoff_counted>200 且含
字典序靠前的仍 live failed lease，7/9 风格账号退避；验证 tick 两次不续期，
并在 min_serving=4 / serviceable=2 缺口下 dry-run 选出退避外账号。
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(HERE))

import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402
import test_bringup_backoff_counted_20261220 as fx  # noqa: E402


def main() -> int:
    now = fx.NOW
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        config_path = base / "rotation.json"
        state_path = base / "state" / "rotation.json"
        control_path = base / "state" / "colab-proxy.json"
        status_path = base / "state" / "colab-proxy-status.json"
        account_map_path = base / "state" / "account-backends.json"
        fx.write_config(config_path, min_serving=4)

        locked = ("cozzy1147", "cozzy1149", "cozzy1163", "cozzy1174", "cozzy1178")
        rows = [
            fx.lease_row("L-active-primary", "primary", "colab-a"),
            fx.lease_row(
                "L-active-warm", "cozzy1141", "colab-b", role=rot.ROLE_WARM
            ),
            fx.lease_row(
                "lease-0000-failed",
                "cozzy1147",
                "colab-c",
                status=rot.FAILED,
                role=rot.ROLE_WARM,
                created=now - 100,
                started=None,
                finished=now - 5,
                error="bootstrap 失败：无 live kernel",
            ),
            fx.lease_row(
                "L-stopped",
                "cozzy1149",
                "colab-e",
                status=rot.STOPPED,
                role=rot.ROLE_WARM,
                finished=now - 5000,
            ),
        ]
        for i in range(10):
            rows.append(
                fx.lease_row(
                    f"lease-history-failed-{i:03d}",
                    locked[i % len(locked)],
                    "colab-c",
                    status=rot.FAILED,
                    role=rot.ROLE_WARM,
                    created=now - 20000 - i,
                    started=None,
                    finished=now - 5000 - i,
                    error="bootstrap 失败",
                )
            )
        for i in range(186):
            rows.append(
                fx.lease_row(
                    f"lease-history-lost-{i:04d}",
                    "cozzy1180" if i % 2 else "cozzy1148",
                    "colab-h" if i % 2 else "colab-g",
                    status=rot.LOST,
                    role=rot.ROLE_WARM,
                    created=now - 30000 - i,
                    started=now - 30000 - i,
                    finished=now - 5000 - i,
                    death_confirmed=True,
                )
            )
        assert len(rows) == 200, len(rows)

        failures_by_account = {
            "cozzy1147": 5495,
            "cozzy1149": 3000,
            "cozzy1163": 2000,
            "cozzy1174": 1200,
            "cozzy1178": 825,
        }
        counted_in = [row["id"] for row in rows if row["status"] == rot.FAILED] + [
            f"Z{i:04d}" for i in range(205)
        ]
        state_path.parent.mkdir(parents=True, exist_ok=True)
        state_path.write_text(
            json.dumps(
                {
                    "bringup_backoff": {
                        slug: {
                            "failures": failures,
                            "until": now + 900,
                            "last_lease": (
                                "lease-0000-failed"
                                if slug == "cozzy1147"
                                else f"old-{slug}"
                            ),
                        }
                        for slug, failures in failures_by_account.items()
                    },
                    "backoff_counted": counted_in,
                }
            )
        )
        mgr = fx.FakeLeaseManager(rows)
        ctl = rc.RotationController(
            mgr,
            config_path=config_path,
            state_path=state_path,
            proxy_control_path=control_path,
            proxy_status_path=status_path,
            account_map_path=account_map_path,
            accounts_provider=lambda: fx.account_dicts(*fx.NINE_ACCOUNTS),
            reachability_provider=lambda host, port: True,
            backend_load_provider=lambda: {},
            now=lambda: now,
        )
        ctl.tick(now)
        first_failures = ctl._backoff["cozzy1147"]["failures"]
        first_until = ctl._backoff["cozzy1147"]["until"]
        plan = ctl.tick(now + 30)
        after_failures = ctl._backoff["cozzy1147"]["failures"]
        after_until = ctl._backoff["cozzy1147"]["until"]
        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        chosen = [a.account for a in creates]
        persisted = json.loads(state_path.read_text())

        assert first_failures == 5495 and after_failures == 5495, (
            first_failures,
            after_failures,
        )
        assert first_until == now + 900 and after_until == now + 900, (
            first_until,
            after_until,
        )
        assert "lease-0000-failed" in persisted["backoff_counted"]
        assert chosen, plan.actions
        assert set(chosen) <= {"cozzy1148", "cozzy1180"}, chosen
        assert not (set(chosen) & set(locked)), chosen
        assert plan.pool_state.get("gap") == 2, plan.pool_state

        print("SMOKE_OK")
        print(
            json.dumps(
                {
                    "leases": len(rows),
                    "backoff_counted_in": len(counted_in),
                    "backoff_counted_out": len(persisted["backoff_counted"]),
                    "cozzy1147_failures_after_two_ticks": after_failures,
                    "cozzy1147_until_delta_from_now": after_until - now,
                    "plan_reason": plan.reason,
                    "plan_actions": [type(a).__name__ for a in plan.actions],
                    "create_accounts": chosen,
                    "pool_state": plan.pool_state,
                },
                ensure_ascii=False,
                sort_keys=True,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
