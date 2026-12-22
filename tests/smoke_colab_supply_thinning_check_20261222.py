#!/usr/bin/env python3
"""Smoke: 真跑 RotationController.tick（部署形态临时目录 + 真落盘）。

场景：pool 已有一条 ACTIVE 成员失联（LOST），另一条 pool 替换租约已 STARTING
超过 bringup_grace_s 仍没 READY（卡住）。修复前“任意 STARTING”会让失联成员
永远不补；修复后应在 max_parallel_bringups 额度内换账号补一台，并在 create
之前把该 backend 的 relay 监听策略真实写到 policy_dir。

断言：
1. 本轮 CreateLease(account=f, role=pool)；
2. manager.create 调用瞬间 <policy_dir>/colab-f.json 已存在；
3. 策略 listen.backend = 映射端口 19007；
4. rotation 状态已落盘，last_plan.actions 含 CreateLease。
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

import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402
import test_pool_scaleout_optimizations as fx  # noqa: E402

NOW = fx.NOW
SLUGS = list("abcdef")


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        config_path = base / "rotation.json"
        state_path = base / "state" / "rotation.json"
        control_path = base / "state" / "colab-proxy.json"
        status_path = base / "state" / "colab-proxy-status.json"
        account_map_path = base / "state" / "account-backends.json"
        relay_status_path = base / "state" / "relay-status.json"
        policy_dir = base / "policy"
        policy_dir.mkdir()

        config_path.write_text(json.dumps({
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "pool": {"enabled": True, "min_serving": 1},
            "accounts": {
                slug: {
                    "backend": f"colab-{slug}",
                    "port": 19002 + i,
                    "budget": {
                        "max_hours_24h": 8,
                        "max_hours_7d": 40,
                        "max_starts_24h": 10,
                    },
                }
                for i, slug in enumerate(SLUGS)
            },
        }))
        account_rows = [
            {
                "slug": slug,
                "enabled": True,
                "cooldown_until": 0.0,
                "consecutive_failures": 0,
                "last_used": None,
            }
            for slug in SLUGS
        ]
        rows = [
            fx.lease_row("L1", "a", "colab-a"),
            fx.lease_row("L2", "b", "colab-b", role=rot.ROLE_WARM),
            fx.lease_row("L3", "c", "colab-c", role=rot.ROLE_POOL),
            fx.lease_row("L4", "d", "colab-d", role=rot.ROLE_POOL),
            fx.lease_row(
                "L5", "e", "colab-e", role=rot.ROLE_POOL, status=rot.LOST,
                finished=NOW - 10,
            ),
            fx.lease_row(
                "L6", "e", "colab-e", role=rot.ROLE_POOL, status=rot.STARTING,
                created=NOW - 600,
            ),
        ]
        mgr = fx.FakeLeaseManager(rows)
        original_create = mgr.create

        def checking_create(account, *, name=None, role="active", ttl_s=None):
            backend = name or "colab-a"
            mgr.policy_seen_at_create[backend] = (
                policy_dir / f"{backend}.json"
            ).exists()
            return original_create(account, name=name, role=role, ttl_s=ttl_s)

        mgr.create = checking_create  # type: ignore[method-assign]
        mgr.policy_seen_at_create = {}
        ctl = rc.RotationController(
            mgr,
            config_path=config_path,
            state_path=state_path,
            proxy_control_path=control_path,
            proxy_status_path=status_path,
            account_map_path=account_map_path,
            relay_status_path=relay_status_path,
            relay_policy_dir=policy_dir,
            relay_policy_src_dir=ROOT / "harness" / "relay-backends",
            accounts_provider=lambda: account_rows,
            reachability_provider=lambda host, port: True,
            backend_load_provider=lambda: {},
            now=lambda: NOW,
        )
        plan = ctl.tick(NOW)

        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        assert [(a.account, a.role) for a in creates] == [("f", rot.ROLE_POOL)], plan.actions
        assert mgr.policy_seen_at_create.get("colab-f") is True, mgr.policy_seen_at_create
        policy = json.loads((policy_dir / "colab-f.json").read_text())
        assert policy["name"] == "colab-f", policy
        assert policy["listen"]["backend"] == 19007, policy["listen"]
        persisted = json.loads(state_path.read_text())
        last = persisted["last_plan"]
        assert last["reason"] == "pool replace lost", last
        assert "CreateLease" in last["actions"], last["actions"]
        print("SMOKE_OK")
        print(json.dumps({
            "plan_reason": plan.reason,
            "create": [{"account": a.account, "role": a.role} for a in creates],
            "policy": policy["listen"],
            "policy_seen_at_create": mgr.policy_seen_at_create,
            "pool_state": last.get("pool_state"),
        }, ensure_ascii=False, sort_keys=True))
        logging_setup.reset("rotation")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
