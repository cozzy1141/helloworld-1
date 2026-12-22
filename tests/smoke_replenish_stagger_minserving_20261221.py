#!/usr/bin/env python3
"""Smoke: 真跑 RotationController.tick（dry-run）验证 min_serving 与 warm 错峰。

合成状态三组（2026-12-21 现网 2/4 + 错峰等待 438s 的同类快照）：

* 2/4：低于下限 → 错峰放行，立即补 warm（不再等 438s）；
* 4/4：达标 → 错峰照旧，不补 warm；
* 全冷却：低于下限但所有账号冷却 → 如实报未补位原因（不假装有动作）。

用 9 账号、min_serving=4、stagger_s=1800 的配置，NOW 固定；两条可服务租约
的 started=NOW-1362，于是错峰剩余正好 438s（1800-1362）。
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

NOW = fx.NOW
STAGGER_S = rot.DEFAULT_CREATE_STAGGER_S
YOUNG = 1362.0  # 1800 - 1362 = 438s 错峰剩余


def _accounts(*, cooling: bool = False) -> list[dict]:
    rows = fx.account_dicts(*fx.NINE_ACCOUNTS)
    if cooling:
        for row in rows:
            row["cooldown_until"] = NOW + 900
    return rows


def _run(base: Path, tag: str, rows: list[dict], accounts: list[dict]):
    d = base / tag
    d.mkdir()
    config_path = d / "rotation.json"
    state_path = d / "state" / "rotation.json"
    fx.write_config(config_path, min_serving=4)
    doc = json.loads(config_path.read_text())
    doc["stagger_s"] = STAGGER_S
    config_path.write_text(json.dumps(doc))
    mgr = fx.FakeLeaseManager(rows)
    ctl = rc.RotationController(
        mgr,
        config_path=config_path,
        state_path=state_path,
        proxy_control_path=d / "state" / "colab-proxy.json",
        proxy_status_path=d / "state" / "colab-proxy-status.json",
        account_map_path=d / "state" / "account-backends.json",
        accounts_provider=lambda: accounts,
        reachability_provider=lambda host, port: True,
        backend_load_provider=lambda: {},
        now=lambda: NOW,
    )
    plan = ctl.tick(NOW)
    persisted = json.loads(state_path.read_text())
    return plan, persisted["last_plan"]


def main() -> int:
    serving2 = [
        fx.lease_row("L-active", "primary", "colab-a", created=NOW - YOUNG),
        fx.lease_row(
            "L-pool",
            "cozzy1141",
            "colab-b",
            role=rot.ROLE_POOL,
            created=NOW - YOUNG,
        ),
    ]
    serving4 = serving2 + [
        fx.lease_row(
            f"L-pool-{i}",
            slug,
            backend,
            role=rot.ROLE_POOL,
            created=NOW - YOUNG,
        )
        for i, (slug, backend) in enumerate(
            [("cozzy1147", "colab-c"), ("cozzy1148", "colab-d")], start=2
        )
    ]
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        # 1) 2/4：错峰不挡补位。
        plan_a, log_a = _run(base, "two-of-four", serving2, _accounts())
        creates_a = [a for a in plan_a.actions if isinstance(a, rot.CreateLease)]
        assert [a.role for a in creates_a] == [rot.ROLE_WARM], plan_a.actions
        assert log_a["pool_state"]["serviceable"] == 2, log_a["pool_state"]
        assert log_a["pool_state"]["min_serving"] == 4, log_a["pool_state"]
        assert log_a["pool_state"]["gap"] == 2, log_a["pool_state"]
        assert log_a["pool_state"]["stagger_bypass"] == "below_min_serving", log_a["pool_state"]
        assert abs(log_a["pool_state"]["stagger_wait_s"] - 438.0) < 1e-6, log_a["pool_state"]
        assert "min_serving unmet 2/4" in plan_a.reason, plan_a.reason
        assert "错峰放行" in plan_a.reason, plan_a.reason

        # 2) 4/4：达标后错峰照旧。
        plan_b, log_b = _run(base, "four-of-four", serving4, _accounts())
        assert not [a for a in plan_b.actions if isinstance(a, rot.CreateLease)], plan_b.actions
        assert log_b["pool_state"]["serviceable"] == 4, log_b["pool_state"]
        assert log_b["pool_state"]["top_up_blocked"] == "stagger", log_b["pool_state"]
        assert abs(log_b["pool_state"]["stagger_wait_s"] - 438.0) < 1e-6, log_b["pool_state"]
        assert "错峰等待" in plan_b.reason, plan_b.reason

        # 3) 全冷却：如实报未补位原因，不产生创建动作。
        plan_c, log_c = _run(base, "all-cooling", serving2[:1], _accounts(cooling=True))
        assert not [a for a in plan_c.actions if isinstance(a, rot.CreateLease)], plan_c.actions
        assert log_c["pool_state"]["top_up_blocked"] == "backoff", log_c["pool_state"]
        assert "min_serving unmet 1/4" in plan_c.reason, plan_c.reason
        assert "未补位原因" in plan_c.reason, plan_c.reason
        assert "backoff" in plan_c.reason, plan_c.reason
        assert any(
            isinstance(a, rot.Alert) and a.kind == "min_serving_unmet"
            for a in plan_c.actions
        ), plan_c.actions

        print("SMOKE_OK")
        print(
            json.dumps(
                {
                    "2of4_reason": plan_a.reason,
                    "2of4_pool_state": log_a["pool_state"],
                    "4of4_reason": plan_b.reason,
                    "4of4_pool_state": log_b["pool_state"],
                    "cooling_reason": plan_c.reason,
                    "cooling_pool_state": log_c["pool_state"],
                },
                ensure_ascii=False,
                sort_keys=True,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
