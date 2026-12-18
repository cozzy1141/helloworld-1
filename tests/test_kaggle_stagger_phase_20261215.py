#!/usr/bin/env python3
"""2026-12-15 五槽错峰相位修复专项测试（离线、不触网、不读 token）。

审计结论（5224 同分支结算）：synced-wave attractor——
1. lead wave ladder 用相位间隔（周期/5）而非旧的 30min ``min_gap``；
2. ``expiry_override`` 在任何时刻放行、旧只剩 30min 硬底，同步波以 30min
   间隔连推、逐代复制同相位簇；
3. ``queue_latency`` 样本混入仍在排队的 elapsed（每个 tick 覆写）与
   ``queue_timeout`` 的 28800s 截断值，把 queue p50/p95、queue_est、
   自适应 lead 全部低估（五台 remaining 同步约 1.9h、queue p50 4.5–5h、
   runtime 12h 的现场）。

本文件覆盖三处修复与验收：
* 样本清洗：只有观测到 RUNNING 的完成样本进 p50/p95；
* 波次阶梯 = 相位间隔 × (n-1)，分组尺度 = 一个相位；
* expiry_override 只在覆盖 deadline 后触发，且一次破相位后须等满一个
  相位才可再破；handover 退休在相位门之后；
* 48h 种子同步波仿真：active 不归零、push 间隔以相位为主、remaining 离散。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import kaggle_lease as kl  # noqa: E402
import test_kaggle_lease as base  # noqa: E402

T0 = base.T0


def _row(rid: str, **kw):
    row = {
        "id": rid,
        "account": "balsercamps",
        "slot": 0,
        "status": kl.LEASE_STOPPED,
        "created": T0 - 3600,
        "updated": T0 - 3600,
    }
    row.update(kw)
    return row


# ── 1. queue_latency 样本清洗 ─────────────────────────────────────────────


def test_queue_samples_exclude_censored_and_timeout(tmp_path):
    """仍排队的 elapsed 与 queue_timeout 截断样本不得进 p50/p95 样本池。"""
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, _api, _ = base.make_ctrl(tmp_path, [acct])
    completed_s = 5 * 3600
    rows = [
        _row("acct/done-1", queue_latency_s=completed_s, started=T0 - 7200,
             started_at=T0 - 7200, activated_at=T0 - 7200),
        _row("acct/done-2", queue_latency_s=completed_s, queue_completed=True),
        _row("acct/done-3", queue_latency_s=completed_s, started=T0 - 86400,
             started_at=T0 - 86400, activated_at=T0 - 86400),
        _row("acct/queued-1", status=kl.LEASE_STARTING,
             queue_latency_s=600, queue_latency_censored=True),
        _row("acct/queued-2", status=kl.LEASE_STARTING, queue_latency_s=1200),
        _row("acct/timeout-1", status=kl.LEASE_LOST, lost_reason="queue_timeout",
             queue_latency_s=28800, queue_timeout=True),
    ]
    for r in rows:
        ctrl.store.upsert(r)
    samples = ctrl._queue_latency_samples(T0, ctrl.store.all())
    assert samples == [completed_s, completed_s, completed_s], samples
    # 清洗后 p50 不被删失小值拉低：queue_est 应是实测 5h 而非被污染的低值。
    value, detail = ctrl._queue_est(T0, ctrl.store.all())
    assert value == completed_s and detail["source"] == "state_p50"
    # 自适应 lead 同样只看完成样本：p95=5h → lead=6h。
    lead, lead_detail = ctrl._effective_successor_lead_s(T0, ctrl.store.all())
    assert lead == completed_s + kl.DEFAULT_SUCCESSOR_LEAD_MARGIN_S
    assert lead_detail["p95_s"] == completed_s


def test_tick_marks_censored_while_queued_and_completed_on_running(tmp_path):
    """状态机层面：排队 tick 写入的 elapsed 必须标删失，RUNNING 后才成样本。"""
    ctrl, api, _ = base.make_ctrl(tmp_path)
    ctrl.reconcile(now=T0)
    rec = ctrl.store.all()[0]
    ctrl.reconcile(now=T0 + 14 * 60)  # 仍 queued
    row = ctrl.store.get(rec["id"])
    assert row["queue_latency_s"] == 14 * 60  # UI/审计可见的已流逝时间
    assert row["queue_latency_censored"] is True
    assert ctrl._queue_latency_samples(T0 + 14 * 60, ctrl.store.all()) == []
    api.statuses[rec["ref"]] = "running"
    ctrl.reconcile(now=T0 + 15 * 60)
    row = ctrl.store.get(rec["id"])
    assert row["status"] == kl.LEASE_ACTIVE
    assert row["queue_completed"] is True and row["queue_latency_censored"] is False
    assert ctrl._queue_latency_samples(T0 + 15 * 60, ctrl.store.all()) == [15 * 60]


# ── 2. 波次分组与阶梯尺度 = 相位间隔 ─────────────────────────────────────


def test_lead_wave_grouping_uses_phase_interval_not_min_gap(tmp_path):
    """anchor 相距 ≤ 一个相位（3.4h）算同一波；30min 尺度下 2h 外的槽会被漏掉。"""
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, _api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    preds = []
    for slot in range(3):
        rec = base._active_lease_in_slot(ctrl, slot, started=T0)
        rec["drain_at"] = int(T0 + 11 * 3600 + slot * (2 * 3600 if slot < 2 else 7 * 3600))
        rec["expires_at"] = int(rec["drain_at"] + 3600)
        ctrl.store.upsert(rec)
        preds.append(rec)
    spacing = ctrl._lead_wave_spacing_s(acct, T0 + 60, ctrl.store.all())
    # queue_est 无完成样本 → 回落默认 5h → 间隔 (12h+5h)/5 = 3.4h（周期/5）。
    assert spacing == kl.stagger_interval_s(5, kl.SESSION_MAX_S, kl.DEFAULT_STAGGER_QUEUE_EST_S)
    wave = ctrl._lead_wave_pending(preds[0], T0 + 60, ctrl.store.all(), spacing)
    wave_slots = {r["slot"] for r in wave}
    assert wave_slots == {0, 1}, f"+2h 的槽应同波、+9h 的不入波，实际 {wave_slots}"


def test_lead_wave_ladder_triggers_one_phase_earlier_per_pending_slot(tmp_path):
    """3 台同 anchor 的波次：触发点提前 lead + 2×相位（不是 lead + 2×30min）。"""
    acct = base.make_account(tmp_path, max_concurrent=5, max_starts_per_day=40)
    clock = [T0]
    ctrl, api, _ = base.make_ctrl(
        tmp_path, [acct], clock=lambda: clock[0], max_starts=40
    )
    ctrl.cfg.provisioning = False
    anchor = int(T0 + 30 * 3600)
    for slot in range(3):
        rec = base._active_lease_in_slot(ctrl, slot, started=T0)
        rec["drain_at"] = anchor
        rec["expires_at"] = anchor + 3600
        rec["queue_latency_s"] = 5 * 3600
        ctrl.store.upsert(rec)
    rows = ctrl.store.all()
    spacing = ctrl._lead_wave_spacing_s(acct, T0 + 60, rows)
    interval5, _ = ctrl._stagger_interval(acct, T0 + 60, rows)
    assert spacing == interval5 == (12 * 3600 + 5 * 3600) / 5
    lead, _d = ctrl._effective_successor_lead_s(T0 + 60, rows)
    trigger = anchor - lead - spacing * 2
    pushes = len(api.pushed)
    clock[0] = trigger - 60
    ctrl.reconcile(now=trigger - 60)
    assert len(api.pushed) == pushes, "阶梯触发点前不得 push"
    clock[0] = trigger + 1
    ctrl.reconcile(now=trigger + 1)
    assert len(api.pushed) == pushes + 1, "到达阶梯触发点必须开始按相位串行 push"
    stamped = [
        r for r in ctrl.store.all() if r.get("lead_wave_slots") == 3
    ]
    assert stamped, "首推前代必须留波次审计字段"
    assert stamped[0]["lead_wave_interval_s"] == int(round(spacing))
    assert stamped[0]["lead_wave_ladder_s"] == int(round(spacing * 2))


# ── 3. expiry_override 只在 deadline 后触发，且一次破相位后等满一个相位 ──


def test_override_window_blocks_second_break_within_one_phase(tmp_path):
    """最近一次提交本身是 override 时，同波次其余槽不得再连续破相位。

    4h 硬底后只有“相位 > 4h”的配置（如 2 槽 8.5h 相位）才可能用 override
    在硬底已满、相位未满的窗口内破相位；此时同波次只准破一次。
    """
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, _api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    last = ctrl._start_lease(acct, T0, slot=0)
    assert last is not None
    anchor = int(T0 + 7 * 3600)  # deadline = anchor - 5h(queue_est默认) - 1h = T0+1h
    now = T0 + 5 * 3600  # 已过 deadline 与 4h 硬底；未满 2 槽相位 8.5h
    # 无 override 痕迹：deadline 后紧急放行。
    allowed, gate = ctrl._stagger_gate(acct, 1, now, ctrl.store.all(), expiry_override=anchor)
    assert allowed and gate["reason"] == "expiry_override", gate
    # 最近一次提交是 override（前代已留痕）→ 本槽必须等相位，不连续破相位。
    last["lead_successor_expiry_override_at"] = int(T0)
    ctrl.store.upsert(last)
    allowed, gate = ctrl._stagger_gate(acct, 1, now, ctrl.store.all(), expiry_override=anchor)
    assert not allowed and gate["reason"] == "phase_pace", gate
    assert gate["next_allowed_at"] > now
    # 相位到了照常放行（phase_due 路径不受一次窗口限制）。
    later = T0 + kl.stagger_interval_s(2, kl.SESSION_MAX_S, kl.DEFAULT_STAGGER_QUEUE_EST_S) + 60
    allowed, gate = ctrl._stagger_gate(acct, 1, later, ctrl.store.all(), expiry_override=anchor)
    assert allowed, gate


def test_handover_retire_happens_only_after_gate_allows(tmp_path):
    """相位门挡住时，已交接的前代不能被提前退休（否则白丢一个 active）。"""
    acct = base.make_account(tmp_path, max_concurrent=2, max_starts_per_day=40)
    clock = [T0]
    ctrl, api, _ = base.make_ctrl(
        tmp_path, [acct], clock=lambda: clock[0],
        session_count=lambda rec: 0, max_starts=40,
    )
    ctrl.cfg.provisioning = False
    ctrl.cfg.proactive_reclaim = True
    ctrl.cfg.stagger_desync = False  # 隔离变量：只测 handover 与相位门的先后
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    other = base._active_lease_in_slot(ctrl, 1, started=T0)
    assert other is not None
    trigger = int(rec["drain_at"] - kl.SUCCESSOR_LEAD_MIN_S)
    recent = ctrl._start_lease(acct, trigger - 600, slot=0)
    assert recent is not None
    ctrl.store.upsert(rec)
    pushes = len(api.pushed)
    clock[0] = trigger
    ctrl.reconcile(now=trigger)
    row = ctrl.store.get(rec["id"])
    assert row["status"] == kl.LEASE_ACTIVE, "门未放行时前代不得被 handover 退休"
    assert not row.get("lead_handover_at")
    assert len(api.pushed) == pushes


# ── 4. 48h 种子同步波仿真验收 ─────────────────────────────────────────────


def test_seeded_synced_wave_48h_active_never_zero_remaining_discrete(tmp_path):
    """种子同步波（5 台同 started/drain、queue=5h）48h：active 不归零、
    push 间隔以相位为主（短 gap 不连续出现）、末期 remaining 已离散。"""
    queue_s = 5 * 3600
    phase_s = kl.stagger_interval_s(5, kl.SESSION_MAX_S, queue_s)
    acct = base.make_account(tmp_path, max_concurrent=5, max_starts_per_day=40)
    clock = [T0]
    ctrl, api, _ = base.make_ctrl(
        tmp_path, [acct], clock=lambda: clock[0],
        session_count=lambda rec: 0, max_starts=40,
    )
    ctrl.cfg.provisioning = False
    ctrl.cfg.proactive_reclaim = True
    pred_refs = set()
    for slot in range(5):
        rec = ctrl._start_lease(acct, T0 - queue_s + slot * 600, slot=slot)
        assert rec is not None
        rec["status"] = kl.LEASE_ACTIVE
        rec["started"] = int(T0)
        rec["started_at"] = int(T0)
        rec["activated_at"] = int(T0)
        rec["queue_latency_s"] = int(queue_s)
        rec["queue_completed"] = True
        rec["expires_at"] = int(T0 + ctrl.cfg.session_max_s)
        rec["drain_at"] = int(T0 + ctrl.cfg.drain_at_s)
        ctrl.store.upsert(rec)
        api.statuses[rec["ref"]] = "running"
        pred_refs.add(rec["ref"])
    push_times: dict[str, float] = {}
    online: list[int] = []
    t = T0 + 600
    end = T0 + 48 * 3600
    while t <= end:
        clock[0] = t
        for ref, at in list(push_times.items()):
            if api.statuses.get(ref) == "queued" and t >= at + queue_s:
                api.statuses[ref] = "running"
        snap = ctrl.reconcile(now=t)
        online.append(sum(1 for r in snap["leases"] if r["status"] == kl.LEASE_ACTIVE))
        for spec, _env in api.pushed:
            if spec.ref not in push_times and spec.ref not in pred_refs:
                push_times[spec.ref] = t
        t += 600
    pushes = sorted(push_times.values())
    gaps = [b - a for a, b in zip(pushes, pushes[1:], strict=False)]
    assert online and min(online) >= 1, f"48h 内 active 归零: min={min(online)}"
    assert gaps and min(gaps) >= kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S, gaps
    short = [g < phase_s * 0.9 for g in gaps]
    # 短 gap（deadline 紧急）不得连续出现：一次破相位后必须等满一个相位。
    assert not any(a and b for a, b in zip(short, short[1:], strict=False)), gaps
    # 主间距是相位：过半数的 gap 应在相位量级（修复前几乎全是 30min）。
    assert sum(1 for g in gaps if g >= phase_s * 0.9) >= len(gaps) // 2, gaps
    # remaining 离散：仿真末尾 active 的 drain_at 不再挤成一簇。
    drains = sorted(
        int(r["drain_at"]) for r in ctrl.store.all() if r["status"] == kl.LEASE_ACTIVE
    )
    assert len(drains) >= 2
    assert drains[-1] - drains[0] >= phase_s, [round((d - T0) / 3600, 2) for d in drains]
