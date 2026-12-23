#!/usr/bin/env python3
"""Smoke: 真跑 RotationController.tick（enabled，临时部署目录，真实落盘）。

场景：3 账号 floor=2，仅 1 条 active（serviceable=1 缺口=1），错峰等待 438s
（below_min_serving 放行补位）；同时租约存储里近 1h 已创建 8 条（1 active +
7 已停止历史行），触发全局 8/hr 限流丢掉 warm CreateLease。

断言：本轮无 CreateLease；alert=create_rate_limited；last_plan.reason 明说
rate limited 且不含“错峰放行”；last_plan.pool_state 无 stagger_bypass /
stagger_bypass_detail / stagger_wait_s 残留。
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "harness"))

import logging_setup  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402

NOW = 4_000_000.0
SLUGS = ["a", "b", "c"]
BUDGET = {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10}


def row(lid, account, backend, *, status=rot.ACTIVE, role=rot.ROLE_ACTIVE,
        created=NOW - 10, finished=None):
    return {
        "id": lid,
        "account": account,
        "name": backend,
        "status": status,
        "role": role,
        "created": created,
        "started": created if status != rot.STOPPED else None,
        "expires_at": NOW + 6 * 3600,
        "draining": False,
        "draining_since": None,
        "finished": finished,
        "unassigned": False,
        "probe_failures": 0,
        "degraded": False,
    }


class FakeMgr:
    def __init__(self, rows):
        self.rows = rows
        self.creates = []

    def list(self):
        return [dict(r) for r in self.rows]

    def create(self, account, *, name=None, role="active", ttl_s=None):
        self.creates.append((account, name, role))
        raise AssertionError("rate limited tick must not create")

    def stop(self, lease_id, **kw):
        raise AssertionError("no stop expected")


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="r2-smoke-") as tmp:
        base = Path(tmp)
        config_path = base / "rotation.json"
        state_path = base / "state" / "rotation.json"
        policy_dir = base / "policy"
        policy_dir.mkdir()
        accounts_cfg = {
            slug: {
                "backend": f"colab-{slug}",
                "port": 19002 + i,
                "budget": BUDGET,
            }
            for i, slug in enumerate(SLUGS)
        }
        config_path.write_text(json.dumps({
            "enabled": True,
            "lead_s": 3600,
            "window_s": 21600,
            "stagger_s": 1800,
            "max_creates_per_hour": 8,
            "pool": {"min_serving": 2},
            "accounts": accounts_cfg,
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
            row("active-1", "a", "colab-a", created=NOW - 1362.0),
        ]
        for i in range(7):
            rows.append(row(
                f"old-{i}", SLUGS[i % 3], f"colab-{SLUGS[i % 3]}",
                status=rot.STOPPED, role=rot.ROLE_POOL,
                created=NOW - 100.0 - i, finished=NOW - 50.0,
            ))
        mgr = FakeMgr(rows)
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
        assert creates == [], creates
        alerts = [a.kind for a in plan.actions if isinstance(a, rot.Alert)]
        assert "create_rate_limited" in alerts, alerts
        persisted = json.loads(state_path.read_text())
        last = persisted["last_plan"]
        ps = last["pool_state"]
        assert ps["serviceable"] == 1 and ps["min_serving"] == 2 and ps["gap"] == 1, ps
        assert ps["top_up_blocked"] == "rate_limited", ps
        assert "stagger_bypass" not in ps, ps
        assert "stagger_bypass_detail" not in ps, ps
        assert "stagger_wait_s" not in ps, ps
        assert "未补位原因: rate limited" in last["reason"], last["reason"]
        assert "错峰放行" not in last["reason"], last["reason"]
        cap = persisted.get("capacity", {})
        print("SMOKE_OK")
        print(json.dumps({
            "creates": mgr.creates,
            "actions": last["actions"],
            "plan_reason": last["reason"],
            "pool_state": ps,
            "creates_last_hour": cap.get("creates_last_hour"),
            "max_creates_per_hour": cap.get("max_creates_per_hour"),
            "alerts": alerts,
        }, ensure_ascii=False, sort_keys=True))
        logging_setup.reset("rotation")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
