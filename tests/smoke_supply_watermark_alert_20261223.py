#!/usr/bin/env python3
"""Smoke: 真跑 RotationController.tick，验证供给水位落盘/告警/不误补台。

场景 A（real rows 变薄）：
  relay-status group 的 ``agents`` 是真实 agent 行，但只有 colab-a；
  一条 ACTIVE 租约、floor=2 → 本轮应 CreateLease，同时水位样本
  colab=1/observed=true，并打开 ``pool_agents_low:colab``。

场景 B（agents 缺失 ≠ 0）：
  group 指名 colab-a/b 但没有 ``agents`` 字段；两条服务租约、floor=2、
  N=3（cap=2）。若把缺失折成 0，会误判缺口 2 并狂建租约；正确口径是未知 →
  不打开低水位告警、不因水位额外补台（CreateLease=[]）。

断言都读写真实临时文件（rotation.json / relay-status.json），不碰生产状态。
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
SLUGS = ("primary", "cozzy1141", "cozzy1147")


def relay_doc(*, groups: list[dict]) -> dict:
    return {"version": 1, "updated": NOW, "groups": groups}


def backend_states(*names: str) -> list[dict]:
    return [
        {
            "name": name,
            "addr": f"127.0.0.1:{19002 + i}",
            "listen": True,
            "error": "",
        }
        for i, name in enumerate(names)
    ]


def run_scenario(base: Path, *, relay: dict, leases: list[dict]) -> dict:
    config_path = base / "rotation.json"
    state_path = base / "state" / "rotation.json"
    control_path = base / "state" / "colab-proxy.json"
    status_path = base / "state" / "colab-proxy-status.json"
    account_map_path = base / "state" / "account-backends.json"
    relay_status_path = base / "state" / "relay-status.json"
    policy_dir = base / "policy"
    policy_dir.mkdir(parents=True)
    relay_status_path.parent.mkdir(parents=True, exist_ok=True)
    relay_status_path.write_text(json.dumps(relay))

    config_path.write_text(
        json.dumps(
            {
                "enabled": True,
                "lead_s": 3600,
                "window_s": 21600,
                "pool": {"enabled": True, "min_serving": 2},
                "accounts": {
                    slug: {
                        "backend": f"colab-{chr(ord('a') + i)}",
                        "port": 19002 + i,
                        "budget": {
                            "max_hours_24h": 8,
                            "max_hours_7d": 40,
                            "max_starts_24h": 10,
                        },
                    }
                    for i, slug in enumerate(SLUGS)
                },
            }
        )
    )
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
    mgr = fx.FakeLeaseManager(leases)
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
        port_probe=lambda port: True,
        now=lambda: NOW,
    )
    plan = ctl.tick(NOW)
    persisted = json.loads(state_path.read_text())
    watermark = persisted["supply_watermark"]
    latest = watermark["samples"][-1]
    colab = latest["pools"]["colab"]
    alerts = [
        row for row in persisted["alerts"] if row.get("kind") == "supply_watermark"
    ]
    pool_watermark = persisted["last_plan"]["pool_state"].get("supply_watermark") or {}
    return {
        "plan_reason": plan.reason,
        "actions": [type(a).__name__ for a in plan.actions],
        "creates": [
            {"account": a.account, "role": a.role}
            for a in plan.actions
            if isinstance(a, rot.CreateLease)
        ],
        "watermark": {
            "relay_fresh": latest["relay_fresh"],
            "unknown_groups": latest["unknown_groups"],
            "colab": colab,
            "observed_pools": latest["observed_pools"],
            "errors": latest["errors"],
        },
        "open_alerts": watermark["open_alerts"],
        "alerts": alerts,
        "pool_state_colab": (pool_watermark.get("pools") or {}).get("colab"),
    }


def main() -> int:
    results: dict[str, dict] = {}
    with tempfile.TemporaryDirectory(prefix="supply-watermark-smoke-") as tmp:
        root = Path(tmp)

        results["thin_real_rows"] = run_scenario(
            root / "a",
            relay=relay_doc(
                groups=[
                    {
                        "id": "18881",
                        "enabled": True,
                        "agents": [
                            {"backend": "colab-a", "name": "exec-1"},
                        ],
                        "members": ["colab-a"],
                        "backends": ["colab-a"],
                        "backend_states": backend_states("colab-a"),
                    }
                ]
            ),
            leases=[fx.lease_row("L1", "primary", "colab-a")],
        )
        row = results["thin_real_rows"]
        assert row["watermark"]["colab"]["relay_agents"] == 1, row
        assert row["watermark"]["colab"]["relay_observed"] is True, row
        assert "pool_agents_low:colab" in row["open_alerts"], row
        assert row["creates"], row
        assert row["pool_state_colab"]["relay_agents"] == 1, row

        results["missing_agents"] = run_scenario(
            root / "b",
            relay=relay_doc(
                groups=[
                    {
                        "id": "18882",
                        "enabled": True,
                        # 关键：没有 agents 字段。
                        "members": ["colab-a", "colab-b"],
                        "backends": ["colab-a", "colab-b"],
                        "backend_states": backend_states("colab-a", "colab-b"),
                    }
                ]
            ),
            leases=[
                fx.lease_row("L1", "primary", "colab-a"),
                fx.lease_row("L2", "cozzy1141", "colab-b", role=rot.ROLE_POOL),
            ],
        )
        row = results["missing_agents"]
        assert row["watermark"]["colab"]["relay_agents"] is None, row
        assert row["watermark"]["colab"]["relay_observed"] is False, row
        assert "pool_agents_low:colab" not in row["open_alerts"], row
        assert row["creates"] == [], row

        print("SMOKE_OK")
        print(json.dumps(results, ensure_ascii=False, sort_keys=True))
        logging_setup.reset("rotation")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
