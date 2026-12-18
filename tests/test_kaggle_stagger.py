#!/usr/bin/env python3
"""相位错峰（stagger）单测：离线、不触网、不读 token。

对应 fix/kaggle-slot-stagger-20261214 的四个必测行为：

1. 相位节流：同账号相邻两次 kernel 提交至少间隔 ``(session_max+queue_est)/slots``，
   同一 tick 不再整批补满空槽；
2. 冷启动例外必须显式开关（``stagger_cold_start_batch``）且留日志，默认不整批；
3. 提前 drain（desync）只动**无会话**的空闲槽，有会话/会话数未知的槽一律不碰；
4. ``queue_est`` 取状态文件里近 7 天实测 queue_latency 的滚动 p50，样本不足回落
   保守默认，并可在配置里覆盖。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import kaggle_lease as kl  # noqa: E402
import test_kaggle_lease as base  # noqa: E402

T0 = base.T0
QUEUE_EST_S = 5 * 3600


def interval_for(slots: int) -> float:
    """(session_max + queue_est) / slots —— 相位审计口径（非有效提交间隔）。"""
    return kl.stagger_interval_s(slots, 12 * 3600, QUEUE_EST_S)


def effective_interval_for(slots: int) -> float:
    """生产有效提交间隔 = max(相位, 4h push_gap 硬底)。"""
    return max(interval_for(slots), float(kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S))


# ── 1. 相位节流 ─────────────────────────────────────────────────────────


def test_pool_fills_at_most_one_slot_per_phase(tmp_path):
    """5 槽全空：同 tick 只提交 1 个，其余按相位逐个补（旧行为是同 tick 5 个）。"""
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    assert interval_for(5) == 12240  # (12h + 5h) / 5 相位
    iv = effective_interval_for(5)
    assert iv == 4 * 3600  # 2026-12-18 生产硬底 max(相位, 4h)

    assert ctrl._ensure_pool(T0) == 1, "冷启动第一次提交"
    assert len(api.pushed) == 1
    assert ctrl._ensure_pool(T0 + 60) == 0, "同 tick/同相位不再补"
    assert ctrl._ensure_pool(T0 + iv - 1) == 0
    assert ctrl._ensure_pool(T0 + iv + 1) == 1
    assert ctrl._ensure_pool(T0 + iv + 2) == 0
    assert ctrl._ensure_pool(T0 + 2 * iv + 1) == 1
    # 三个相位 → 三个槽，且提交时刻严格分开（每次只推进一个槽）
    assert sorted(int(r["slot"]) for r in ctrl.store.all()) == [0, 1, 2]
    push_times = sorted(float(r["pushed_at"]) for r in ctrl.store.all())
    assert push_times[1] - push_times[0] >= iv
    assert push_times[2] - push_times[1] >= iv


def test_phase_gate_reports_reason_and_slot_phase(tmp_path):
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, _, _ = base.make_ctrl(tmp_path, [acct])
    allowed, gate = ctrl._stagger_gate(acct, 0, T0)
    assert allowed and gate["reason"] == "cold_start"
    assert gate["interval_s"] == int(interval_for(5))

    assert ctrl._start_lease(acct, T0, slot=0) is not None
    allowed, gate = ctrl._stagger_gate(acct, 4, T0 + 60)
    assert not allowed
    assert gate["reason"] == "phase_pace"
    assert gate["slot"] == 4
    assert gate["phase_s"] == int(4 * effective_interval_for(5)), (
        "槽位相位 = slot * max(phase, push_gap)"
    )
    assert gate["next_allowed_at"] == int(T0 + effective_interval_for(5))
    assert gate["empty_slots"] == 4


def test_single_slot_account_is_not_paced(tmp_path):
    """单票账号不存在同账号羊群，节流只会拖慢接班 → 直接放行。"""
    acct = base.make_account(tmp_path, max_concurrent=1)
    ctrl, _, _ = base.make_ctrl(tmp_path, [acct])
    assert ctrl._start_lease(acct, T0, slot=0) is not None
    allowed, gate = ctrl._stagger_gate(acct, 0, T0 + 1)
    assert allowed and gate["reason"] == "single_slot_account"


def test_successor_pushes_are_phase_throttled(tmp_path):
    """两个槽同时退休（同步批）→ 同 tick 只起 1 个接班，另一个等下一相位。"""
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False  # 只测 successor 路径，避免 _ensure_pool 掺和
    recs = [base._active_lease_in_slot(ctrl, slot) for slot in range(5)]
    iv = effective_interval_for(5)
    now = T0 + iv + 60  # 已过一个有效提交间隔：允许提交
    ctrl._retire(ctrl.store.get(recs[3]["id"]), "drained", now, lost=False)
    ctrl._retire(ctrl.store.get(recs[4]["id"]), "drained", now, lost=False)
    pushes = len(api.pushed)

    assert ctrl._start_successors(now) == 1, "同 tick 只起一个接班"
    assert len(api.pushed) == pushes + 1
    assert ctrl._start_successors(now) == 0
    assert ctrl._start_successors(now + 60) == 0, "同相位内不再提交"
    assert ctrl._start_successors(now + iv) == 1, "下一相位才补第二个槽"
    assert len(api.pushed) == pushes + 2
    blocked = [
        r for r in ctrl.store.all() if r.get("stagger_wait_reason") == "phase_pace"
    ]
    assert blocked, "被挡下的接班要留审计字段（不静默丢）"


def test_stagger_disabled_restores_legacy_batch(tmp_path):
    """逃生开关：关掉 stagger 立即回到旧行为（同 tick 填满），便于回滚。"""
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.stagger_enabled = False
    assert ctrl._ensure_pool(T0) == 5
    assert len(api.pushed) == 5
    allowed, gate = ctrl._stagger_gate(acct, 0, T0)
    assert allowed and gate["reason"] == "disabled"


# ── 2. 冷启动例外 ───────────────────────────────────────────────────────


def test_cold_start_batch_off_by_default(tmp_path, capsys):
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    capsys.readouterr()
    assert ctrl.cfg.stagger_cold_start_batch is False
    assert ctrl._ensure_pool(T0) == 1, "默认冷启动也只提交一个"
    assert "stagger_cold_start_batch" not in capsys.readouterr().err


def test_cold_start_batch_override_fills_pool_and_logs(tmp_path, capsys):
    sub = tmp_path / "override"
    sub.mkdir()
    acct = base.make_account(sub, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(sub, [acct])
    ctrl.cfg.stagger_cold_start_batch = True
    capsys.readouterr()
    assert ctrl._ensure_pool(T0) == 5, "显式 override 才允许整批"
    assert len(api.pushed) == 5
    err = capsys.readouterr().err
    assert "stagger_cold_start_batch" in err, "整批必须留日志（不静默）"
    assert "reason=explicit_override" in err
    # override 只在「池全空」时生效：已有 live 后仍按相位节流。
    assert ctrl._ensure_pool(T0 + 60) == 0


# ── 3. 提前 drain（desync）不杀有会话的槽 ────────────────────────────────


def test_desync_early_drains_only_session_free_slots(tmp_path):
    sessions = {0: 0, 1: 4, 2: 0, 3: 0, 4: 7}
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(
        tmp_path, [acct], session_count=lambda rec: sessions[int(rec["slot"])],
        proactive_reclaim=True,
    )
    for slot in range(5):
        base._active_lease_in_slot(ctrl, slot)
    iv = interval_for(5)
    drain_at = int(T0 + 11 * 3600)
    assert {int(r["drain_at"]) for r in ctrl.store.all()} == {drain_at}, "同步批（同 tick 提交）"

    start = int(drain_at - iv + 1)  # 进入提前 drain 窗口
    assert ctrl._desync_synchronized_slots(start) == 1
    marked = [r for r in ctrl.store.all() if r.get("stagger_desync_at")]
    assert len(marked) == 1
    assert marked[0]["slot"] in (0, 2, 3), "只允许无会话的槽"
    assert marked[0]["drain_at"] == start
    assert marked[0]["stagger_desync_prev_drain_at"] == drain_at

    # 同一相位不再动第二个（一次一个，逐步拉开）
    assert ctrl._desync_synchronized_slots(start + 60) == 0
    # 下一个相位 → 再排空一个无会话槽
    assert ctrl._desync_synchronized_slots(start + iv + 1) == 1
    desynced = {r["slot"] for r in ctrl.store.all() if r.get("stagger_desync_at")}
    assert len(desynced) == 2
    assert not (desynced & {1, 4}), "有会话的槽 drain_at 绝不提前"

    for slot in (1, 4):
        rec = [r for r in ctrl.store.all() if int(r["slot"]) == slot][0]
        assert int(rec["drain_at"]) == drain_at, "有会话的槽保持原 drain 时刻"
        assert not rec.get("stagger_desync_at")


def test_desync_skips_unknown_session_count(tmp_path):
    acct = base.make_account(tmp_path, max_concurrent=3)
    ctrl, _, _ = base.make_ctrl(
        tmp_path, [acct], session_count=lambda rec: None, proactive_reclaim=True
    )
    for slot in range(3):
        base._active_lease_in_slot(ctrl, slot)
    iv = interval_for(3)
    assert ctrl._desync_synchronized_slots(int(T0 + 11 * 3600 - iv + 1)) == 0, (
        "会话数未知（None）宁可不 desync，也不能排空可能有会话的槽"
    )


def test_desync_respects_disable_switch(tmp_path):
    sessions = {0: 0, 1: 0}
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, _, _ = base.make_ctrl(
        tmp_path, [acct], session_count=lambda rec: sessions[int(rec["slot"])],
        proactive_reclaim=True,
    )
    for slot in range(2):
        base._active_lease_in_slot(ctrl, slot)
    ctrl.cfg.stagger_desync = False
    assert ctrl._desync_synchronized_slots(int(T0 + 11 * 3600)) == 0


def test_desync_drain_makes_reconcile_retire_session_free_slot(tmp_path):
    """提前 drain 只是把 drain_at 提前；真正的退休仍走既有 _tick_lease 路径。"""
    sessions = {0: 0, 1: 5}
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, api, _ = base.make_ctrl(
        tmp_path, [acct], session_count=lambda rec: sessions[int(rec["slot"])],
        proactive_reclaim=True,
    )
    recs = [base._active_lease_in_slot(ctrl, slot) for slot in range(2)]
    iv = interval_for(2)
    now = int(T0 + 11 * 3600 - iv + 1)
    ctrl.reconcile(now=now)
    idle = ctrl.store.get(recs[0]["id"])
    busy = ctrl.store.get(recs[1]["id"])
    assert idle["status"] == kl.LEASE_STOPPED, "无会话的空闲槽被提前排空退休"
    assert idle["lost_reason"] == "drained"
    assert busy["status"] == kl.LEASE_ACTIVE, "有会话的槽不受影响"
    assert not busy.get("stagger_desync_at")


def test_proactive_reclaim_defers_drain_below_online_floor_until_successor_ready(
    tmp_path,
):
    """5 槽账号在线=3 时，11h 主动排空不得退休前代制造缺口（旧行为 min=2）。

    在线=4 时才允许回收一个旧租约，且回收后仍保持 3 个 ACTIVE。
    """
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, _, _ = base.make_ctrl(
        tmp_path,
        [acct],
        session_count=lambda rec: 0,
        proactive_reclaim=True,
    )
    ctrl.cfg.provisioning = False
    ctrl.cfg.stagger_desync = False
    recs = [
        base._active_lease_in_slot(ctrl, slot, started=T0)
        for slot in range(3)
    ]
    at_drain = int(T0 + 11 * 3600 + 60)
    ctrl.reconcile(now=at_drain)
    for rec in recs:
        row = ctrl.store.get(rec["id"])
        assert row["status"] == kl.LEASE_ACTIVE, "在线=3 时不得提前回收"
        assert not row.get("draining"), "在线=3 时不得进入 draining"

    # successor 就绪（第 4 个 ACTIVE）后，旧口径恢复：只回收一个，仍保持 3 在线。
    successor = base._active_lease_in_slot(
        ctrl, 3, started=at_drain - 6 * 3600
    )
    ctrl.reconcile(now=at_drain + 60)
    rows = [ctrl.store.get(r["id"]) for r in recs]
    stopped = [r for r in rows if r["status"] == kl.LEASE_STOPPED]
    assert len(stopped) == 1, "在线=4 时仅允许回收一个旧租约"
    assert stopped[0]["reclaim_reason"] == "drained"
    assert sum(1 for r in rows if r["status"] == kl.LEASE_ACTIVE) == 2
    assert ctrl.store.get(successor["id"])["status"] == kl.LEASE_ACTIVE
    assert (
        sum(
            1
            for r in ctrl.store.all()
            if r["account"] == acct.slug and r["status"] == kl.LEASE_ACTIVE
        )
        == 3
    )


# ── 4. queue_est = 滚动 p50 ─────────────────────────────────────────────


def test_queue_est_uses_rolling_p50_of_measured_samples():
    assert kl.queue_latency_p50([]) is None
    assert kl.queue_latency_p50([3 * 3600]) == 3 * 3600
    assert kl.queue_latency_p50([4, 5, 6]) == 5

    value, detail = kl.rolling_queue_est([])
    assert value == kl.DEFAULT_STAGGER_QUEUE_EST_S
    assert detail["source"] == "default" and detail["samples"] == 0

    samples = [4.0 * 3600, 4.5 * 3600, 5.0 * 3600, 6.0 * 3600]
    value, detail = kl.rolling_queue_est(samples)
    assert value == int(round(4.75 * 3600)), "偶数样本取中间两值均值"
    assert detail["source"] == "state_p50" and detail["samples"] == 4

    # 样本不足 → 保守默认（不拿一两个样本猜）
    value, detail = kl.rolling_queue_est([3 * 3600], min_samples=3)
    assert value == kl.DEFAULT_STAGGER_QUEUE_EST_S
    assert detail["source"] == "default"

    # 非法值被忽略
    value, _ = kl.rolling_queue_est([0, -1, None, 4 * 3600, 4 * 3600, 4 * 3600])
    assert value == 4 * 3600


def test_phase_interval_follows_state_p50(tmp_path):
    """queue_est 来自状态文件实测样本 → 间隔 = (12h + p50)/5，而不是写死常量。"""
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    for i, q in enumerate([3 * 3600, 3 * 3600, 3 * 3600]):
        rec = base._active_lease_in_slot(ctrl, i)
        rec["queue_latency_s"] = q
        rec["updated"] = T0
        ctrl.store.upsert(rec)

    value, detail = ctrl._queue_est(T0 + 60, ctrl.store.all())
    assert (value, detail["source"]) == (3 * 3600, "state_p50")
    interval, plan = ctrl._stagger_interval(acct, T0 + 60, ctrl.store.all())
    assert interval == pytest.approx((12 * 3600 + 3 * 3600) / 5)
    assert plan["queue_est_s"] == 3 * 3600
    assert plan["cycle_s"] == 15 * 3600

    # 滚动窗口外的旧样本不参与（7 天前）
    for rec in ctrl.store.all():
        rec["updated"] = T0 - kl.QUEUE_LATENCY_SAMPLE_WINDOW_S - 3600
        ctrl.store.upsert(rec)
    value, detail = ctrl._queue_est(T0 + 60, ctrl.store.all())
    assert value == kl.DEFAULT_STAGGER_QUEUE_EST_S
    assert detail["source"] == "default"


def test_queue_est_config_override_wins(tmp_path):
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.stagger_queue_est_s = 7200
    value, detail = ctrl._queue_est(T0, ctrl.store.all())
    assert value == 7200 and detail["source"] == "config"


# ── 配置面（账号文件旋钮 / 环境变量 / 快照） ─────────────────────────────


def test_lease_config_overrides_apply_stagger_keys(tmp_path):
    path = tmp_path / "kaggle-accounts.json"
    path.write_text(
        json.dumps(
            {
                "accounts": [],
                "lease": {
                    "stagger_enabled": False,
                    "stagger_queue_est_s": 5400,
                    "stagger_cold_start_batch": True,
                    "stagger_desync": False,
                    "stagger_desync_window_s": 1800,
                },
            }
        )
    )
    overrides = kl._lease_config_overrides(path)
    assert set(overrides) >= {
        "stagger_enabled",
        "stagger_queue_est_s",
        "stagger_cold_start_batch",
        "stagger_desync",
        "stagger_desync_window_s",
    }
    cfg = kl.apply_lease_config_overrides(kl.KaggleLeaseConfig(), overrides)
    assert cfg.stagger_enabled is False
    assert cfg.stagger_queue_est_s == 5400
    assert cfg.stagger_cold_start_batch is True
    assert cfg.stagger_desync is False
    assert cfg.stagger_desync_window_s == 1800
    # 负值被夹到 0（0 = 走滚动 p50 / 自动一个相位）
    cfg2 = kl.apply_lease_config_overrides(
        kl.KaggleLeaseConfig(), {"stagger_queue_est_s": -5, "stagger_desync_window_s": -1}
    )
    assert cfg2.stagger_queue_est_s == 0 and cfg2.stagger_desync_window_s == 0


def test_env_stagger_switches(tmp_path, monkeypatch):
    accounts = tmp_path / "kaggle-accounts.json"
    accounts.write_text(json.dumps({"accounts": []}))
    monkeypatch.setenv("KAGGLE_STAGGER", "0")
    monkeypatch.setenv("KAGGLE_STAGGER_QUEUE_EST_S", "5400")
    monkeypatch.setenv("KAGGLE_STAGGER_COLD_START_BATCH", "1")
    monkeypatch.setenv("KAGGLE_STAGGER_DESYNC", "0")
    cfg = kl.load_lease_config(accounts)
    assert cfg.stagger_enabled is False
    assert cfg.stagger_queue_est_s == 5400
    assert cfg.stagger_cold_start_batch is True
    assert cfg.stagger_desync is False


def test_snapshot_exposes_stagger_plan(tmp_path):
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl._ensure_pool(T0)
    snap = ctrl.snapshot(now=T0 + 60)
    st = snap["stagger"]
    assert st["enabled"] is True
    assert st["cold_start_batch"] is False
    assert st["desync"] is True
    plan = st["accounts"]["balsercamps"]
    assert plan["interval_s"] == int(interval_for(5))
    assert plan["cycle_s"] == int(12 * 3600 + QUEUE_EST_S)
    assert plan["queue_est"]["source"] == "default"
    eff = int(effective_interval_for(5))
    assert plan["effective_interval_s"] == eff
    assert plan["slot_phase_s"] == [0, eff, 2 * eff, 3 * eff, 4 * eff]
    assert plan["push_allowed"] is False
    assert plan["gate_reason"] == "phase_pace"
    assert plan["next_push_at"] == int(T0 + eff)
    rows = [r for r in snap["leases"] if r["status"] == kl.LEASE_STARTING]
    assert rows and rows[0]["pushed_at"] == int(T0), "快照暴露提交时刻，供扫描核验相位"


# ── 生产装配：未注入 provider 时用 relay /v1/health 实测会话数 ─────────────


def test_desync_probes_relay_health_when_no_provider_injected(tmp_path, monkeypatch):
    """生产默认装配（无注入 provider）：探针说 0 会话 → 才提前排空。"""
    acct = base.make_account(tmp_path, max_concurrent=3)
    ctrl, _, _ = base.make_ctrl(tmp_path, [acct], proactive_reclaim=True)
    assert ctrl._session_count_injected is False
    for slot in range(3):
        base._active_lease_in_slot(ctrl, slot)
    calls: list[str] = []

    def fake_probe(rec, cfg, *, now=0.0, ports=None):
        calls.append(str(rec.get("slot")))
        return 0 if str(rec.get("slot")) == "0" else 2

    monkeypatch.setattr(kl, "relay_session_count", fake_probe)
    iv = interval_for(3)
    now = int(T0 + 11 * 3600 - iv + 1)
    assert ctrl._desync_synchronized_slots(now) == 1
    marked = [r for r in ctrl.store.all() if r.get("stagger_desync_at")]
    assert [str(r["slot"]) for r in marked] == ["0"], "只有探到 0 会话的槽被提前排空"
    assert calls and set(calls) <= {"0", "1", "2"}


def test_desync_probe_unreachable_never_drains(tmp_path, monkeypatch):
    """relay 探不到（None）→ 一个都不动：宁可相位不齐，也不误杀可能有会话的槽。"""
    acct = base.make_account(tmp_path, max_concurrent=3)
    ctrl, _, _ = base.make_ctrl(tmp_path, [acct], proactive_reclaim=True)
    for slot in range(3):
        base._active_lease_in_slot(ctrl, slot)
    monkeypatch.setattr(
        kl, "relay_session_count", lambda rec, cfg, *, now=0.0, ports=None: None
    )
    iv = interval_for(3)
    assert ctrl._desync_synchronized_slots(int(T0 + 11 * 3600 - iv + 1)) == 0
    assert not [r for r in ctrl.store.all() if r.get("stagger_desync_at")]


def test_relay_session_count_parses_health_and_fails_closed(monkeypatch):
    cfg = kl.KaggleLeaseConfig(health_backend_ports={"kaggle-balsercamps": 19018})
    rec = {"backend": "kaggle-balsercamps", "account": "balsercamps"}
    assert kl.relay_backend_port(rec, cfg) == (19018, "override")

    monkeypatch.setattr(
        kl, "fetch_relay_health", lambda host, port, timeout_s=0: (200, {"sessions": 3, "suspended": 1}, "ok")
    )
    assert kl.relay_session_count(rec, cfg) == 3, "取 sessions/suspended 最大值"

    for payload in ((503, None, "status=503"), (200, {"foo": 1}, "no fields"), (200, "notdict", "bad")):
        monkeypatch.setattr(
            kl, "fetch_relay_health", lambda *a, _p=payload, **k: _p
        )
        assert kl.relay_session_count(rec, cfg) is None, f"任何异常报文都回 None：{payload}"

    # 端口解析不到 → None（不猜 0）
    monkeypatch.setattr(kl, "default_health_backend_ports", lambda *a, **k: {})
    assert kl.relay_session_count({"backend": "kaggle-unknown"}, kl.KaggleLeaseConfig()) is None
    assert kl.relay_backend_port({"backend": ""}, cfg) == (0, "")
