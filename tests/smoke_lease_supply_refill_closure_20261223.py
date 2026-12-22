#!/usr/bin/env python3
"""Smoke: 真跑 RotationController.tick（enabled，临时部署目录，真实落盘）。

两段，都是真实控制器 tick，不是只调纯函数：

1. **水位采样 → 补台触发**：3 账号 floor=2，active=colab-a、warm=colab-b；
   relay-status 的 agents 只有 colab-a（colab-b 明确无执行端），/v1/health
   可达。断言水位按 relay 证据降到 1、缺口 1，并真的发出 pool CreateLease。
2. **失败退避**：1 账号空池，``manager.create`` 抛错。断言当场写
   ``bringup_backoff`` 到 rotation.json，下一 tick 不再重撞同一账号。

输出已脱敏（账号用 a/b/c，无凭据）。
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
BUDGET = {"max_hours_24h": 8, "max_hours_7d": 40, "max_starts_24h": 10}


def lease_row(lid, account, backend, *, role):
    return {
        "id": lid,
        "account": account,
        "name": backend,
        "status": rot.ACTIVE,
        "role": role,
        "created": NOW - 60,
        "started": NOW - 60,
        "expires_at": NOW + 6 * 3600,
        "draining": False,
        "draining_since": None,
        "finished": None,
        "unassigned": False,
        "probe_failures": 0,
        "degraded": False,
    }


class FakeMgr:
    def __init__(self, rows=None, *, create_error=None):
        self.rows = [dict(r) for r in (rows or [])]
        self.create_error = create_error
        self.create_calls = []

    def list(self):
        return [dict(r) for r in self.rows]

    def create(self, account, *, name=None, role="active", ttl_s=None):
        backend = name or "colab-a"
        self.create_calls.append((account, backend, role))
        if self.create_error is not None:
            raise self.create_error
        rec = lease_row(f"new-{len(self.rows)}", account, backend, role=role)
        rec["expires_at"] = NOW + (ttl_s or 6 * 3600)
        self.rows.append(rec)
        return dict(rec)

    def find_by_name(self, name):
        return next((dict(r) for r in self.rows if r.get("name") == name), None)

    def stop(self, lease_id, **kw):
        for row in self.rows:
            if row["id"] == lease_id:
                row["status"] = rot.STOPPED
                return dict(row)
        raise KeyError(lease_id)


def make_ctl(root: Path, mgr: FakeMgr, slugs) -> rc.RotationController:
    policy_dir = root / "policy"
    policy_dir.mkdir()
    config_path = root / "rotation.json"
    config_path.write_text(json.dumps({
        "enabled": True,
        "lead_s": 3600,
        "window_s": 21600,
        "stagger_s": 1800,
        "max_creates_per_hour": 8,
        "pool": {"min_serving": 2},
        "accounts": {
            slug: {"backend": f"colab-{slug}", "port": 19000 + i, "budget": BUDGET}
            for i, slug in enumerate(slugs)
        },
    }))
    return rc.RotationController(
        mgr,
        config_path=config_path,
        state_path=root / "state" / "rotation.json",
        proxy_control_path=root / "state" / "colab-proxy.json",
        proxy_status_path=root / "state" / "colab-proxy-status.json",
        account_map_path=root / "state" / "account-backends.json",
        relay_status_path=root / "state" / "relay-status.json",
        relay_policy_dir=policy_dir,
        relay_policy_src_dir=ROOT / "harness" / "relay-backends",
        accounts_provider=lambda: [
            {
                "slug": slug,
                "enabled": True,
                "cooldown_until": 0.0,
                "consecutive_failures": 0,
                "last_used": None,
            }
            for slug in slugs
        ],
        reachability_provider=lambda host, port: True,
        backend_load_provider=lambda: {},
        now=lambda: NOW,
    )


def phase_water_level() -> dict:
    with tempfile.TemporaryDirectory(prefix="refill-water-") as tmp:
        root = Path(tmp)
        relay = root / "state" / "relay-status.json"
        relay.parent.mkdir(parents=True)
        relay.write_text(json.dumps({
            "updated": NOW,
            "groups": [{
                "backend_states": [
                    {"name": "colab-a", "addr": "127.0.0.1:18881", "listen": True},
                    {"name": "colab-b", "addr": "127.0.0.1:18882", "listen": True},
                ],
                "agents": [{"backend": "colab-a", "name": "pi"}],
            }],
        }))
        mgr = FakeMgr([
            lease_row("L1", "a", "colab-a", role=rot.ROLE_ACTIVE),
            lease_row("L2", "b", "colab-b", role=rot.ROLE_WARM),
        ])
        ctl = make_ctl(root, mgr, ("a", "b", "c"))
        ctl.tick(NOW)
        ps = json.loads((root / "state" / "rotation.json").read_text())["last_plan"]["pool_state"]
        assert len(mgr.create_calls) == 1, mgr.create_calls
        assert mgr.create_calls[0][2] == rot.ROLE_POOL, mgr.create_calls
        assert ps["serviceable"] == 1 and ps["gap"] == 1, ps
        assert ps["unreachable"] == 1, ps
        logging_setup.reset("rotation")
        return {
            "create": mgr.create_calls,
            "pool_state": {
                k: ps.get(k)
                for k in ("serviceable", "min_serving", "gap", "unreachable", "top_up")
            },
        }


def phase_failure_backoff() -> dict:
    with tempfile.TemporaryDirectory(prefix="refill-backoff-") as tmp:
        root = Path(tmp)
        mgr = FakeMgr([], create_error=RuntimeError("relay create exploded"))
        ctl = make_ctl(root, mgr, ("a",))
        ctl.tick(NOW)
        persisted = json.loads((root / "state" / "rotation.json").read_text())
        entry = (persisted.get("bringup_backoff") or {}).get("a") or {}
        assert entry.get("failures") == 1, persisted.get("bringup_backoff")
        ctl.tick(NOW + 1)
        assert len(mgr.create_calls) == 1, mgr.create_calls
        logging_setup.reset("rotation")
        return {
            "create_calls": len(mgr.create_calls),
            "bringup_backoff": {
                "a": {"failures": entry.get("failures"), "until": entry.get("until")}
            },
        }


def main() -> int:
    water = phase_water_level()
    backoff = phase_failure_backoff()
    print("SMOKE_OK")
    print(json.dumps({"water_level_refill": water, "failure_backoff": backoff},
                     ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
