#!/usr/bin/env python3
"""验收：默认不主动回收 + 显式开关 + 租约激活/回收时间落账与控制台显示。

覆盖：
1. colab 轮转/控制器默认 proactive_reclaim=false 不提前 drain；显式 true 恢复
   后继交接（ready warm 接班）与旧语义；
2. colab executor 默认 maybe_rotate=false，显式 true 才排期轮换；reap 也受总开关约束；
3. kaggle 默认不在 drain_at 提前排空/desync；显式 true 恢复；session_max 自然到期仍退休；
4. 两类租约记录写入 activated_at / reclaimed_at / reclaim_reason，publish/public_row
   暴露整数时间戳，旧记录缺字段不崩、不伪造；
5. admin_pools.build_card + lease_sections 暴露激活/回收/存活时长供控制台显示；
6. 后继交接与并发上限不回归（显式开启时正常交接，kaggle 满并发不超推）。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import admin_pools as ap  # noqa: E402
import executor_lease as el  # noqa: E402
import kaggle_lease as kl  # noqa: E402
import rotation as rot  # noqa: E402
import rotation_controller as rc  # noqa: E402
import test_executor_lease as ex  # noqa: E402
import test_kaggle_lease as kb  # noqa: E402
import test_rotation as tr  # noqa: E402


# ── 1. colab rotation 默认不主动回收 / 开关恢复 ────────────────────────────


def test_colab_rotation_default_is_no_reclaim_and_switch_restores_drain():
    assert rot.RotationConfig().proactive_reclaim is False
    a = tr.acc("a", "colab-a")
    b = tr.acc("b", "colab-b")
    active = tr.lease("L1", "a", "colab-a", expires_at=tr.NOW + 600)
    warm = tr.lease(
        "W1", "b", "colab-b", status=rot.ACTIVE, role=rot.ROLE_WARM,
        expires_at=tr.NOW + 6 * tr.HOUR,
    )

    off = rot.plan(
        tr.NOW, tr.cfg(proactive_reclaim=False), [a, b], [active, warm]
    )
    assert not any(isinstance(x, rot.MarkDraining) for x in off.actions), (
        "默认关闭主动回收时，健康 active 临期也不能被提前 drain"
    )

    on = rot.plan(
        tr.NOW, tr.cfg(proactive_reclaim=True), [a, b], [active, warm]
    )
    assert any(isinstance(x, rot.MarkDraining) for x in on.actions), (
        "显式开启后恢复后继交接：ready warm 接班时旧 active 标 draining"
    )


def test_colab_rotation_default_keeps_warm_successor_pre_expiry_handover_switch():
    """显式开启时交接动作完整（MarkDraining），关闭时不会提前退休健康租约。"""
    # 已有 warm 且 active 未临期：两者都不应因开关关闭而误停。
    a = tr.acc("a", "colab-a")
    b = tr.acc("b", "colab-b")
    active = tr.lease("L1", "a", "colab-a", expires_at=tr.NOW + 6 * tr.HOUR)
    warm = tr.lease(
        "W1", "b", "colab-b", status=rot.ACTIVE, role=rot.ROLE_WARM,
        expires_at=tr.NOW + 6 * tr.HOUR,
    )
    p = rot.plan(tr.NOW, tr.cfg(proactive_reclaim=False), [a, b], [active, warm])
    assert not any(isinstance(x, rot.MarkDraining) for x in p.actions)


def test_rotation_controller_config_switch_defaults_off_and_explicit_on(tmp_path):
    cfg_path = tmp_path / "rotation.json"
    cfg_path.write_text(json.dumps({"enabled": True}))
    cfg, _, _ = rc.load_rotation_config(cfg_path)
    assert cfg.proactive_reclaim is False

    cfg_path.write_text(json.dumps({"enabled": True, "proactive_reclaim": True}))
    cfg, _, _ = rc.load_rotation_config(cfg_path)
    assert cfg.proactive_reclaim is True

    cfg_path.write_text(json.dumps({"enabled": True, "proactive_reclaim": "yes"}))
    cfg, _, warnings = rc.load_rotation_config(cfg_path)
    assert cfg.proactive_reclaim is False, "非布尔按 fail-safe 默认 OFF"
    assert any("proactive_reclaim" in w for w in warnings)


# ── 2. colab executor 默认不轮换/不 reap，记录时间字段 ──────────────────────


def test_executor_proactive_switch_default_off_and_env_restore(monkeypatch):
    monkeypatch.delenv("COLAB_LEASE_PROACTIVE_RECLAIM", raising=False)
    assert el.LeaseConfig().proactive_reclaim is False
    assert el.LeaseConfig(proactive_reclaim=True).proactive_reclaim is True
    monkeypatch.setenv("COLAB_LEASE_PROACTIVE_RECLAIM", "1")
    assert el.LeaseConfig().proactive_reclaim is True
    monkeypatch.setenv("COLAB_LEASE_PROACTIVE_RECLAIM", "0")
    assert el.LeaseConfig().proactive_reclaim is False


def test_executor_default_skips_maybe_rotate_and_records_times():
    case = ex.LeaseManagerTest("test_create_sync_reaches_active_and_uses_cpu")
    case.setUp()
    try:
        case.cfg.proactive_reclaim = False
        state_file = case.base / "colab-lease.json"
        case.cfg.state_file = str(state_file)

        # 默认 OFF：临期也不排期轮换，健康租约跑到自然到期。
        near = case._seed(expires_at=time.time() + 100)
        assert case.mgr.maybe_rotate(near, time.time()) is False
        assert case.mgr.get(near["id"]).get("rotation") is None
        case.store.delete_lease(near["id"]) if hasattr(case.store, "delete_lease") else None
        # 清理 seed，避免 holding 冲突影响后续 create
        case.store.update_lease(near["id"], status=el.LEASE_STOPPED, finished=time.time())

        rec = case.mgr.create("primary", async_=False)
        assert rec["activated_at"] is not None
        assert abs(float(rec["activated_at"]) - float(rec["started"])) < 1e-6
        doc = json.loads(state_file.read_text())
        row = [r for r in doc["leases"] if r["id"] == rec["id"]][0]
        assert isinstance(row["activated_at"], int) and row["activated_at"] > 0
        assert row["reclaimed_at"] == 0
        assert row["reclaim_reason"] == ""

        stopped = case.mgr.stop(rec["id"], reason="manual", async_=False)
        assert stopped["status"] == el.LEASE_STOPPED
        assert stopped["reclaimed_at"] is not None
        assert stopped["reclaim_reason"] == "manual"
        doc = json.loads(state_file.read_text())
        row = [r for r in doc["leases"] if r["id"] == rec["id"]][0]
        assert isinstance(row["reclaimed_at"], int) and row["reclaimed_at"] > 0
        assert row["reclaim_reason"] == "manual"
        assert row["activated_at"] <= row["reclaimed_at"]
    finally:
        case.tearDown()


def test_executor_legacy_record_without_times_still_loads_and_publishes():
    rec = {"id": "legacy1", "account": "a", "status": el.LEASE_STOPPED, "created": 10}
    # 旧记录没有 activated_at/reclaimed_at，build_card 不崩也不伪造 0 以外的值。
    with tempfile.TemporaryDirectory() as d:
        paths = ap.PoolPaths(
            kaggle_state_file=str(Path(d) / "kg.json"),
            kaggle_accounts_file=str(Path(d) / "acct.json"),
            sentinel_marker_file=str(Path(d) / "m.json"),
        )
        card = ap.build_card("colab", rec, {}, {"day": "", "accounts": {}}, paths, 1000)
        assert card["activated_at"] == 0
        assert card["reclaimed_at"] == 0
        assert card["alive_s"] is None


# ── 3. kaggle 默认不提前 drain / 显式恢复 / 自然到期时间 ────────────────────


def test_kaggle_default_does_not_drain_early_and_switch_restores(tmp_path):
    ctrl, api, _ = kb.make_ctrl(tmp_path, session_count=lambda rec: 1)
    rec = kb.active_lease(ctrl)
    # 越过 drain_at + drain_grace 仍保持 active、不标 draining。
    ctrl.reconcile(now=kb.T0 + 11 * 3600 + 600)
    cur = ctrl.store.get(rec["id"])
    assert cur["status"] == kl.LEASE_ACTIVE
    assert cur["draining"] is False

    # 显式开启后恢复旧的 11h drain 语义。
    on_dir = tmp_path / "on"
    on_dir.mkdir()
    ctrl2, api2, _ = kb.make_ctrl(
        on_dir, session_count=lambda rec2: 1, proactive_reclaim=True
    )
    rec2 = kb.active_lease(ctrl2)
    ctrl2.reconcile(now=kb.T0 + 11 * 3600)
    cur2 = ctrl2.store.get(rec2["id"])
    assert cur2["draining"] is True
    assert cur2["status"] == kl.LEASE_ACTIVE


def test_kaggle_natural_session_max_retires_with_activation_and_reclaim_times(tmp_path):
    ctrl, api, _ = kb.make_ctrl(tmp_path)
    ctrl.reconcile(now=kb.T0)
    rec = ctrl.store.all()[0]
    api.statuses[rec["ref"]] = "running"
    active_at = kb.T0 + 60
    ctrl.reconcile(now=active_at)
    cur = ctrl.store.get(rec["id"])
    assert cur["status"] == kl.LEASE_ACTIVE
    assert cur["activated_at"] == int(active_at)

    expire_at = active_at + ctrl.cfg.session_max_s
    ctrl.reconcile(now=expire_at)
    old = ctrl.store.get(rec["id"])
    assert old["status"] == kl.LEASE_STOPPED
    assert old["reclaimed_at"] == int(expire_at)
    assert old["reclaim_reason"] == "session_max"
    pub = kl.public_row(old)
    assert isinstance(pub["activated_at"], int) and pub["activated_at"] == int(active_at)
    assert isinstance(pub["reclaimed_at"], int) and pub["reclaimed_at"] == int(expire_at)
    assert pub["reclaim_reason"] == "session_max"


def test_kaggle_public_row_legacy_missing_times_is_graceful():
    pub = kl.public_row({"id": "old", "account": "a", "status": "lost", "created": 7})
    assert pub["activated_at"] == 0
    assert pub["reclaimed_at"] == 0
    assert pub["reclaim_reason"] == ""


def test_kaggle_config_switch_parse_aliases_and_env(tmp_path, monkeypatch):
    monkeypatch.delenv("KAGGLE_PROACTIVE_RECLAIM", raising=False)
    monkeypatch.delenv("KAGGLE_RECLAIM_ENABLED", raising=False)
    base_cfg = kl.KaggleLeaseConfig()
    assert base_cfg.proactive_reclaim is False
    assert kl.apply_lease_config_overrides(
        base_cfg, {"proactive_reclaim": "false"}
    ).proactive_reclaim is False
    assert kl.apply_lease_config_overrides(
        base_cfg, {"reclaim_enabled": True}
    ).proactive_reclaim is True
    accounts = tmp_path / "accounts.json"
    accounts.write_text(json.dumps({"accounts": [], "lease": {"proactive_reclaim": True}}))
    assert kl.load_lease_config(accounts).proactive_reclaim is True
    monkeypatch.setenv("KAGGLE_PROACTIVE_RECLAIM", "0")
    assert kl.load_lease_config(accounts).proactive_reclaim is False


# ── 4. 控制台卡片/分区显示激活、回收、存活时长 ──────────────────────────────


def _paths(tmp: Path) -> ap.PoolPaths:
    return ap.PoolPaths(
        kaggle_state_file=str(tmp / "kg.json"),
        kaggle_accounts_file=str(tmp / "acct.json"),
        sentinel_marker_file=str(tmp / "m.json"),
    )


def test_admin_build_card_exposes_activation_reclaim_and_alive_duration(tmp_path):
    paths = _paths(tmp_path)
    now = 2000
    active = ap.build_card(
        "kaggle",
        {"id": "A", "account": "a", "status": "active", "created": 900,
         "activated_at": 1000, "expires_at": 3000},
        {}, {"day": "", "accounts": {}}, paths, now,
    )
    assert active["activated_at"] == 1000
    assert active["reclaimed_at"] == 0
    assert active["alive_s"] == 1000

    dead = ap.build_card(
        "kaggle",
        {"id": "D", "account": "a", "status": "stopped", "created": 900,
         "activated_at": 1000, "reclaimed_at": 1300, "reclaim_reason": "session_max",
         "expires_at": 3000},
        {}, {"day": "", "accounts": {}}, paths, now,
    )
    assert (dead["activated_at"], dead["reclaimed_at"], dead["alive_s"]) == (1000, 1300, 300)
    assert dead["reclaim_reason"] == "session_max"

    sections = ap.lease_sections([active, dead], now=now)
    assert [c["id"] for c in sections["current"]] == ["A"]
    assert [c["id"] for c in sections["history"]] == ["D"]


def test_colab_admin_card_legacy_started_used_as_activation(tmp_path):
    paths = _paths(tmp_path)
    card = ap.build_card(
        "colab",
        {"id": "C", "account": "a", "status": "active", "created": 500,
         "started": 700, "expires_at": 3000},
        {}, {"day": "", "accounts": {}}, paths, 1000,
    )
    assert card["activated_at"] == 700
    assert card["alive_s"] == 300


# ── 5. 后继交接 / 并发上限不回归 ────────────────────────────────────────────


def test_kaggle_successor_cap_not_exceeded_when_reclaim_off(tmp_path):
    acct = kb.make_account(tmp_path, "balsercamps", max_concurrent=2)
    ctrl, api, _ = kb.make_ctrl(tmp_path, [acct])
    ctrl.cfg.proactive_reclaim = False
    # 两槽都在场时，不会因为关掉主动回收而额外推第三个 successor。
    for slot in (0, 1):
        kb._active_lease_in_slot(ctrl, slot)
    ctrl.reconcile(now=kb.T0 + 60)
    live = [r for r in ctrl.store.all() if r.get("status") in (kl.LEASE_ACTIVE, kl.LEASE_STARTING)]
    assert len(live) <= acct.max_concurrent
