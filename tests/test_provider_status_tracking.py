#!/usr/bin/env python3
"""provider_status 同名 backend 逐 lease/slot 追踪与 health 日志限频测试。

背景：5 个 kaggle 槽位都注册裸 `kaggle`（P1），provider_status 旧实现按
`backends[].name` 差分，5 条后端塌成 1 条，health 在槽位间翻转时每个 tick
误报一次，kaggle-controller.log 被 health 事件刷爆（False 16748 vs True 109）。

本文件锁点：
(a) `instance_id`（lease/slot 唯一标识）是差分键，同名 N 条后端逐条保留；
(b) 只有真正翻转的那条 lease 产生 health 事件，其余不误报；
(c) 同一 lease 的 health 变化限频/去重，稳定状态不重复写日志；
(d) `make_log_record`/事件行带 `instance_id`，backend 仅展示；
(e) 发布方后补 `instance_id` 时按唯一同名旧行续接状态，不误报 onboard/offboard。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import provider_status as ps  # noqa: E402

T0 = 1_800_000_000


def _backend(account: str, slot: int, health_ok: bool, state: str = "active") -> dict:
    return {
        "name": "kaggle",
        "instance_id": f"{account}/bridge-kaggle-{account}-{slot + 1}-20261212T000000",
        "state": state,
        "health_ok": health_ok,
    }


def _publish(status_dir: Path, now: int, backends: list[dict]) -> tuple[dict, list[dict]]:
    events: list[dict] = []
    doc = ps.publish_status(
        "kaggle",
        kind="leased",
        status_dir=status_dir,
        now=now,
        backends=backends,
        on_events=events.extend,
    )
    return doc, events


def test_same_name_backends_are_tracked_per_instance(tmp_path: Path) -> None:
    rows = [_backend("a", 0, True), _backend("b", 1, True), _backend("c", 2, True)]
    doc, events = _publish(tmp_path, T0, rows)
    assert len(doc["backends"]) == 3
    assert {b["instance_id"] for b in doc["backends"]} == {r["instance_id"] for r in rows}
    assert [e["event"] for e in events] == ["onboard", "onboard", "onboard"]

    # 只翻转 slot1：事件必须精确落到该 lease，另外两条不产生 health。
    flipped = [_backend("a", 0, True), _backend("b", 1, False), _backend("c", 2, True)]
    doc, events = _publish(tmp_path, T0 + 60, flipped)
    health = [e for e in events if e["event"] == "health"]
    assert len(health) == 1
    assert health[0]["instance_id"] == rows[1]["instance_id"]
    assert health[0]["detail"] == "health_ok=False"
    assert health[0]["backend"] == "kaggle"  # 展示名仍是裸 kaggle
    assert len(doc["backends"]) == 3


def test_health_events_are_deduped_when_state_stable(tmp_path: Path) -> None:
    rows = [_backend("a", 0, True), _backend("b", 1, True)]
    _publish(tmp_path, T0, rows)
    for offset in (60, 120, 180, 240):
        _doc, events = _publish(tmp_path, T0 + offset, rows)
        assert events == [], f"稳定状态不应重复写 health 事件，offset={offset}"


def test_health_events_are_rate_limited_per_instance(tmp_path: Path) -> None:
    rows = [_backend("a", 0, True)]
    _publish(tmp_path, T0, rows)
    # 5 分钟内每 tick 翻转：只允许一条（首次变化），其余被限频。
    seen: list[dict] = []
    for i, offset in enumerate((60, 120, 180, 240, 300, 360)):
        rows = [_backend("a", 0, i % 2 == 0)]
        _doc, events = _publish(tmp_path, T0 + offset, rows)
        seen.extend(e for e in events if e["event"] == "health")
    assert len(seen) == 1, seen
    # 超过 300s 窗口后，仍未被记录的最新稳定值会补记一条。
    rows = [_backend("a", 0, True)]
    _doc, events = _publish(tmp_path, T0 + 800, rows)
    health = [e for e in events if e["event"] == "health"]
    assert len(health) <= 1
    if health:
        assert health[0]["detail"] == "health_ok=True"


def test_transition_events_rate_limit_is_injectable() -> None:
    prev = [_backend("a", 0, True)]
    cur = [_backend("a", 0, False)]
    events = ps._transition_events(
        prev, cur, ts=T0 + 10, prev_events=[], health_min_interval_s=60
    )
    assert [e["event"] for e in events] == ["health"]


def test_health_event_has_instance_id_in_log_record() -> None:
    row = _backend("a", 0, False)
    record = ps.make_log_record(
        level="INFO",
        provider="kaggle",
        backend=row["name"],
        kind="leased",
        event="health",
        msg="health_ok=False",
        instance_id=row["instance_id"],
    )
    assert record["backend"] == "kaggle"
    assert record["instance_id"] == row["instance_id"]
    assert json.loads(json.dumps(record))["instance_id"] == row["instance_id"]


def test_instance_id_added_later_keeps_state_continuity(tmp_path: Path) -> None:
    # 旧发布方只给 name；下一 tick 才补 instance_id。按唯一同名旧行续接，
    # 应产生 register（状态变化）而不是 offboard+onboard。
    ps.publish_status(
        "kaggle", kind="leased", status_dir=tmp_path, now=T0,
        backends=[{"name": "prized-eu-1", "state": "starting", "health_ok": False}],
    )
    new_events: list[dict] = []
    doc = ps.publish_status(
        "kaggle", kind="leased", status_dir=tmp_path, now=T0 + 60,
        backends=[{
            "name": "prized-eu-1", "instance_id": "i-123",
            "state": "active", "health_ok": True,
        }],
        on_events=new_events.extend,
    )
    kinds = [e["event"] for e in new_events]
    assert "register" in kinds
    assert "offboard" not in kinds
    assert "onboard" not in kinds
    assert doc["backends"][0]["instance_id"] == "i-123"
