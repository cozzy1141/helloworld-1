#!/usr/bin/env python3
"""Smoke: 真跑 RotationController.tick（enabled，真实落盘策略/状态）.

合成 2/4 缺口快照（active+pool 各 1 条，started=NOW-1362，min_serving=4）：
1. 低于 min_serving → 错峰放行，本轮 CreateLease warm 补位；
2. 创建前 Relay 策略真实写到 <policy_dir>/colab-c.json（listen.backend=19004），
   且 manager.create 调用瞬间文件已存在；
3. READY lease 清掉 scheduler 持久化的旧账号冷却；
4. rotation.json 状态落盘含 stagger_bypass / 缺口 / 创建记录。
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
import scheduler as sch  # noqa: E402
import supply_policy as sp  # noqa: E402
import test_colab_supply_thin2_20261221 as fx  # noqa: E402

NOW = fx.NOW
SLUGS = [
    "primary", "cozzy1141", "cozzy1147", "cozzy1148",
    "cozzy1149", "cozzy1163", "cozzy1174", "cozzy1178",
]


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        config_path = base / "rotation.json"
        state_path = base / "state" / "rotation.json"
        policy_dir = base / "policy"
        policy_dir.mkdir()
        sched_state = base / "state" / "scheduler.json"
        accounts = {}
        account_rows = []
        for i, slug in enumerate(SLUGS):
            accounts[slug] = {
                "backend": f"colab-{chr(ord('a') + i)}",
                "port": 19002 + i,
                "budget": fx.BUDGET,
            }
            account_rows.append({
                "slug": slug,
                "enabled": True,
                "cooldown_until": 0.0,
                "consecutive_failures": 0,
                "last_used": None,
            })
        config_path.write_text(json.dumps({
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "stagger_s": 1800,
            "pool": {"min_serving": 4},
            "accounts": accounts,
        }))
        store = sch.StateStore(sched_state)
        store.upsert(sch.Account(
            slug="primary",
            cooldown_until=NOW + 600,
            consecutive_failures=4,
        ))
        rows = [
            fx.lease_row("L-active", "primary", "colab-a", started=NOW - 1362),
            fx.lease_row(
                "L-pool", "cozzy1141", "colab-b",
                role=rot.ROLE_POOL, started=NOW - 1362,
            ),
        ]
        mgr = fx.FakeLeaseManager(rows, store=store)
        original_create = mgr.create

        def checking_create(account, *, name=None, role="active", ttl_s=None):
            backend = name or "colab-a"
            mgr.policy_seen_at_create[backend] = (
                policy_dir / f"{backend}.json"
            ).exists()
            return original_create(account, name=name, role=role, ttl_s=ttl_s)

        mgr.create = checking_create  # type: ignore[method-assign]
        ctl = rc.RotationController(
            mgr,
            config_path=config_path,
            state_path=state_path,
            proxy_control_path=base / "state" / "colab-proxy.json",
            proxy_status_path=base / "state" / "colab-proxy-status.json",
            account_map_path=base / "state" / "account-backends.json",
            relay_status_path=base / "state" / "relay-status.json",
            relay_policy_dir=policy_dir,
            relay_policy_src_dir=ROOT / "harness" / "relay-backends",
            accounts_provider=lambda: account_rows,
            reachability_provider=lambda host, port: True,
            backend_load_provider=lambda: {},
            now=lambda: NOW,
        )
        plan = ctl.tick(NOW)

        creates = [a for a in plan.actions if isinstance(a, rot.CreateLease)]
        assert [a.role for a in creates] == [rot.ROLE_WARM], plan.actions
        assert creates[0].backend == "colab-c", creates[0]
        assert mgr.policy_seen_at_create.get("colab-c") is True, mgr.policy_seen_at_create
        policy = json.loads((policy_dir / "colab-c.json").read_text())
        assert policy["name"] == "colab-c", policy
        assert policy["listen"]["backend"] == 19004, policy["listen"]
        acc0 = store.get("primary")
        assert acc0.cooldown_until == 0.0 and acc0.consecutive_failures == 0, acc0
        persisted = json.loads(state_path.read_text())
        last = persisted["last_plan"]
        assert last["pool_state"]["serviceable"] == 2, last["pool_state"]
        assert last["pool_state"]["gap"] == 2, last["pool_state"]
        assert last["pool_state"]["stagger_bypass"] == "below_min_serving", last["pool_state"]
        assert "CreateLease" in last["actions"], last
        # Shadow 出口登记：现有 supply_policy 影子 JSONL（enabled=False 零消费）
        shadow_path = base / "supply-shadow.jsonl"
        shadow_state = sp.SupplyState()
        shadow_before = shadow_state.to_dict()
        shadow_inv = sp.effective_inventory(
            serviceable=2,
            floor=4,
            reserves={},
            colab_accounts=8,
            colab_survival=0.8,
        )
        shadow_out = sp.evaluate_supply(
            NOW, shadow_state, shadow_inv,
            enabled=False, shadow_path=shadow_path,
        )
        assert shadow_out["mode"] == "shadow", shadow_out
        assert shadow_out["consumed"] is False, shadow_out
        assert shadow_state.to_dict() == shadow_before, shadow_state.to_dict()
        shadow_lines = [
            json.loads(line)
            for line in shadow_path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        assert shadow_lines, "shadow outlet must register decision rows"
        assert set(shadow_lines[0]) == {
            "ts", "kind", "source", "account", "count", "reason", "mode",
        }, shadow_lines[0]
        print("SMOKE_OK")
        print(json.dumps({
            "plan_reason": plan.reason,
            "actions": last["actions"],
            "pool_state": last["pool_state"],
            "policy": policy["listen"],
            "policy_seen_at_create": mgr.policy_seen_at_create,
            "primary_cooldown_until": acc0.cooldown_until,
            "shadow_outlet": {
                "mode": shadow_out["mode"],
                "consumed": shadow_out["consumed"],
                "rows": shadow_lines,
            },
        }, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
