#!/usr/bin/env python3
"""2026-12-15 lead × stagger 根因修复单测（离线、不触网、不读 token）。

复现批次（2026-12-15 09:00 扫描）：06:25 drain 的 5 台队列 167–191min、
successors 直到 05:07–05:31 才被 push（lead ≈0.9h，5 台 24min 内连推，
started/expires 全同），零 stagger；今晚 19:17 drain 后预计再空窗 ≈2h。

覆盖：
1. lead 触发时刻以 ``drain_at`` 为锚（drain 前 ≥4h），自适应 = max(4h, queue p95+1h)；
2. 5 槽 pushed 强制 stagger ≥30min（min_push_gap 硬闸，连 expiry_override 也不破）；
3. ``drain_at - now < 4h`` 且同槽无 starting successor → ALERT + state ``lead_short``；
4. 本批时间线仿真（drain 19:17、queue≈3h）：5 successor 都在 drain 前 ≥4h push、
   相邻 ≥30min、started/expires 互不相同；
5. ``proactive_reclaim`` 默认 False 时健康租约不被回收（票满只告警）。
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


def _seed_queue_samples(ctrl, account_slug: str, queue_s: int, *, n: int | None = None) -> None:
    """近 7 天实测 queue_latency 样本（生产状态文件常态）。"""
    for i in range(n or kl.QUEUE_LATENCY_MIN_SAMPLES):
        ctrl.store.upsert(
            {
                "id": f"{account_slug}/history-queue-sample-{i}",
                "account": account_slug,
                "slot": 0,
                "status": kl.LEASE_STOPPED,
                "queue_latency_s": int(queue_s),
                "created": T0 - 3600 - i,
                "updated": T0 - 3600 - i,
            }
        )


def _seed_batch(
    ctrl,
    *,
    started: float = T0,
    push_span_s: int = 24 * 60,
    slots: int = 5,
) -> list[dict]:
    """造出本批的同步 5 槽：push 05:07–05:31，started 08:17，drain 19:17。

    返回 5 条 active 记录（slot 0..4）。
    """
    account = ctrl.accounts[0]
    out: list[dict] = []
    for slot in range(slots):
        pushed_at = started - ctrl.cfg.drain_at_s + (slot * push_span_s // max(1, slots - 1))
        rec = ctrl._start_lease(account, pushed_at, slot=slot)
        assert rec is not None
        rec["status"] = kl.LEASE_ACTIVE
        rec["started"] = int(started)
        rec["expires_at"] = int(started + ctrl.cfg.session_max_s)
        rec["drain_at"] = int(started + ctrl.cfg.drain_at_s)
        ctrl.store.upsert(rec)
        ctrl.api.statuses[rec["ref"]] = "running"
        out.append(rec)
    return out


# ── 1. lead 触发时刻（锚 drain_at + 自适应 queue p95 + 1h） ────────────────


def test_lead_trigger_zero_point_is_four_hours_before_drain_at(tmp_path):
    """不提前、不迟到：drain 前 4h 整（+1s）才 push；锚点是 drain_at 不是 expires_at。"""
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = rec["drain_at"]
    assert anchor == int(T0 + 11 * 3600), "默认 drain_at = started + 11h"
    trigger_at = anchor - kl.SUCCESSOR_LEAD_MIN_S
    pushes = len(api.pushed)
    # drain 前 4h+60s：不在窗口（remaining 4h+60s > lead 4h）。
    ctrl.reconcile(now=trigger_at - 60)
    assert len(api.pushed) == pushes
    # drain 前恰好 4h：进窗口 → 必须 push（expiry_override 保覆盖）。
    ctrl.reconcile(now=trigger_at)
    assert len(api.pushed) == pushes + 1, "drain 前 <4h 才 push 说明锚点/下限不对"
    pred = ctrl.store.get(rec["id"])
    assert pred["lead_successor_ref"]
    assert pred["lead_lead_s"] == 4 * 3600
    assert pred["lead_remaining_s"] == 4 * 3600
    assert pred["lead_successor_at"] == int(trigger_at)
    # 触发点比旧口径（expires - 6h = T0+6h）晚/早由锚决定：这里是 drain-4h = T0+7h，
    # 与旧 expires 锚（T0+12h）无关 —— 证明换锚已生效。
    assert pred["lead_successor_at"] != int(rec["expires_at"] - 6 * 3600)


def test_adaptive_lead_queue_p95_plus_one_hour_moves_trigger_earlier(tmp_path):
    """queue p95=5.4h → lead=6.4h：触发点自动提前到 drain-6.4h（queue 吃掉 margin）。"""
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    queue_s = int(5.4 * 3600)
    _seed_queue_samples(ctrl, acct.slug, queue_s)
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = rec["drain_at"]
    lead, detail = ctrl._effective_successor_lead_s(anchor, ctrl.store.all())
    assert lead == queue_s + kl.DEFAULT_SUCCESSOR_LEAD_MARGIN_S
    assert detail["anchor"] == "drain_at"
    assert detail["source"] == "queue_p95"
    trigger_at = anchor - lead
    pushes = len(api.pushed)
    ctrl.reconcile(now=trigger_at - 60)
    assert len(api.pushed) == pushes, "lead=6.4h：drain-6.4h 前不得 push"
    ctrl.reconcile(now=trigger_at + 1)
    assert len(api.pushed) == pushes + 1
    pred = ctrl.store.get(rec["id"])
    assert pred["lead_lead_s"] == lead
    snap = ctrl.snapshot(now=trigger_at + 1)
    assert snap["successor_lead"]["effective_s"] == lead
    assert snap["successor_lead"]["p95_s"] == queue_s
    assert snap["successor_lead"]["trigger"] == "drain_at - (queue_p95 + margin)"


def test_lead_trigger_is_configurable_via_accounts_file(tmp_path):
    """lead 可配置：调大 margin/lead 后触发点按配置走（不写死 4h）。"""
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, _, _ = base.make_ctrl(
        tmp_path,
        [acct],
        successor_lead_s=6 * 3600,
        successor_lead_margin_s=3600,
    )
    lead, detail = ctrl._effective_successor_lead_s(T0, ctrl.store.all())
    assert lead == 6 * 3600
    assert detail["configured_s"] == 6 * 3600
    # 下限保护：显式写 1h 仍按 4h 执行。
    ctrl.cfg.successor_lead_s = 3600
    lead, detail = ctrl._effective_successor_lead_s(T0, ctrl.store.all())
    assert lead == kl.SUCCESSOR_LEAD_MIN_S == 4 * 3600


# ── 2. 5 槽 pushed 强制 stagger ≥ 30min ────────────────────────────────────


def test_min_push_gap_blocks_even_expiry_override(tmp_path):
    """硬闸：即使 expiry_override 为保覆盖放行，距上次 push <30min 也不得连推。"""
    acct = base.make_account(tmp_path, max_concurrent=2)  # 相位 8.5h > 最晚提交时刻
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = rec["drain_at"]
    # T0 刚推过前代；30min 内即使覆盖窗口已到也不得 push。
    allowed, gate = ctrl._stagger_gate(
        acct, 1, T0 + 600, ctrl.store.all(), expiry_override=anchor
    )
    assert not allowed
    assert gate["reason"] == "min_push_gap"
    assert gate["min_push_gap_s"] == kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S == 1800
    assert gate["next_allowed_at"] == int(T0 + 1800)
    # 满 30min 后放行（expiry_override 保覆盖）。
    allowed, gate = ctrl._stagger_gate(
        acct, 1, T0 + 1800, ctrl.store.all(), expiry_override=anchor
    )
    assert allowed
    assert gate["reason"] == "expiry_override"


def test_min_push_gap_waits_and_stamps_state(tmp_path):
    """lead 窗口与别的 push 撞在同一 30min 内：gate 挡住并留审计，到点立刻推。"""
    acct = base.make_account(tmp_path, max_concurrent=3)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    pred = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = pred["drain_at"]
    trigger_at = int(anchor - 4 * 3600)  # T0+7h
    # 10min 前刚有别的 push 用了这个账号的相位窗口（如 ensure_pool/覆盖补槽）。
    other = ctrl._start_lease(acct, trigger_at - 600, slot=1)
    assert other is not None
    api.statuses[other["ref"]] = "queued"
    pushes = len(api.pushed)
    ctrl.reconcile(now=trigger_at)
    assert len(api.pushed) == pushes, "30min 内不得连推（即使 lead 窗口已到）"
    row = ctrl.store.get(pred["id"])
    assert row["lead_successor_stagger_reason"] == "min_push_gap"
    assert row["lead_successor_stagger_next_at"] == int(trigger_at - 600 + 1800)
    assert row["lead_successor_gap_wait_s"] == 1200
    waited = [
        r
        for r in ctrl.snapshot(now=trigger_at)["leases"]
        if r["id"] == pred["id"]
    ][0]
    assert waited["stagger_wait_reason"] == "min_push_gap"
    # 满 30min：立刻放行（不额外等一个相位）。
    ctrl.reconcile(now=trigger_at + 1201)
    assert len(api.pushed) == pushes + 1
    assert ctrl.store.get(pred["id"])["lead_successor_ref"]


# ── 3. alert：drain_at-now < 4h 且同槽无 starting successor ────────────────


def test_lead_horizon_alert_fires_without_starting_successor_and_is_in_state(
    tmp_path, capsys
):
    acct = base.make_account(tmp_path, max_concurrent=1)  # 满并发，推不出去
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = rec["drain_at"]
    pushes = len(api.pushed)
    capsys.readouterr()
    # drain-3h59m：进入 4h 告警视野。
    now = anchor - 4 * 3600 + 60
    fired = ctrl._alert_lead_horizon(now)
    err = capsys.readouterr().err
    assert fired == 1
    assert "ALERT successor_lead_short" in err
    assert "reason=drain_horizon_no_successor" in err
    row = [r for r in ctrl.snapshot(now=now)["leases"] if r["id"] == rec["id"]][0]
    assert row["lead_short"] is True, "state 必须能直接判（lead_short）"
    assert row["drain_in_s"] == 3 * 3600 + 59 * 60
    assert row["has_live_successor"] is False
    assert len(api.pushed) == pushes, "满并发不得 push"
    # 1 分钟内重复：同槽抑制（不刷屏）。
    assert ctrl._alert_lead_horizon(now + 60) == 0
    assert "ALERT successor_lead_short" not in capsys.readouterr().err


def test_lead_horizon_alert_silent_when_starting_successor_or_outside_window(tmp_path):
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, _, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = rec["drain_at"]
    # drain-4h-60s：还没进 4h 视野 → 不告警。
    far = anchor - 4 * 3600 - 60
    assert ctrl._alert_lead_horizon(far) == 0
    row = [r for r in ctrl.snapshot(now=far)["leases"] if r["id"] == rec["id"]][0]
    assert row["lead_short"] is False
    # 同槽有 starting successor → 不告警、state lead_short=False。
    succ = ctrl._start_lease(acct, far + 1, slot=1, predecessor=rec)
    assert succ is not None and succ["status"] == kl.LEASE_STARTING
    near = anchor - 3600
    assert ctrl._alert_lead_horizon(near) == 0
    row = [r for r in ctrl.snapshot(now=near)["leases"] if r["id"] == rec["id"]][0]
    assert row["lead_short"] is False
    assert row["has_live_successor"] is True


def test_reconcile_emits_horizon_alert_when_lead_push_blocked(tmp_path, capsys):
    """端到端：票满且 proactive_reclaim 关 → drain<4h 仍无后继 → ALERT + lead_short。"""
    acct = base.make_account(tmp_path, max_concurrent=1)
    clock = [T0]
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct], clock=lambda: clock[0])
    ctrl.cfg.provisioning = False
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    now = rec["drain_at"] - 3 * 3600  # drain 前 3h
    clock[0] = now
    capsys.readouterr()
    snap = ctrl.reconcile(now=now)
    err = capsys.readouterr().err
    assert "ALERT successor_lead_short" in err
    row = [r for r in snap["leases"] if r["id"] == rec["id"]][0]
    assert row["lead_short"] is True
    assert row["successor_alert_reason"] in (
        "at_max_concurrent",
        "drain_horizon_no_successor",
    )
    # 健康租约默认不回收：记录仍 active，未被提前 drain/退休。
    live = ctrl.store.get(rec["id"])
    assert live["status"] == kl.LEASE_ACTIVE
    assert not live.get("stagger_desync_at")
    assert not live.get("lead_handover_at")


# ── 4. 本批时间线仿真：drain 19:17 / queue≈3h ─────────────────────────────


def test_batch_20261215_timeline_successors_four_hours_before_drain_with_stagger(
    tmp_path,
):
    """本批时间线：5 台 08:17 started / 19:17 drain，queue≈3h，无会话空闲槽。

    修复后验收：
    * 5 个 successor 全部在各自前代 drain(19:17) 前 ≥4h 被 push（≤15:17）；
    * 相邻 push 间隔 ≥30min（不再 05:07–05:31 24min 连推 5 台）；
    * 5 个 successor 的 started/expires 互不相同（≥30min 错开）。
    """
    queue_s = 3 * 3600
    started = T0  # 08:17
    drain_at = int(started + 11 * 3600)  # 19:17
    acct = base.make_account(tmp_path, max_concurrent=5, max_starts_per_day=40)
    clock = [started]
    ctrl, api, _ = base.make_ctrl(
        tmp_path,
        [acct],
        clock=lambda: clock[0],
        session_count=lambda rec: 0,  # 无会话空闲槽（可安全交接）
        max_starts=40,
    )
    ctrl.cfg.provisioning = False
    ctrl.cfg.proactive_reclaim = True  # 生产开提前 drain
    _seed_queue_samples(ctrl, acct.slug, queue_s)
    predecessors = _seed_batch(ctrl, started=started)
    assert {r["drain_at"] for r in predecessors} == {drain_at}
    push_times: dict[str, float] = {}
    run_start = started + 10 * 60
    run_end = drain_at + 30 * 60
    t = run_start
    while t <= run_end:
        clock[0] = t
        # 平台排队：push 后 queue_s 才转 RUNNING。
        for ref, at in list(push_times.items()):
            if api.statuses.get(ref) == "queued" and t >= at + queue_s:
                api.statuses[ref] = "running"
        snap = ctrl.reconcile(now=t)
        for spec, _env in api.pushed:
            if spec.ref not in push_times and spec.ref not in {
                r["ref"] for r in predecessors
            }:
                push_times[spec.ref] = t
        # 前代在 19:17 drain（proactive_reclaim 下由 _tick_lease 退休）。
        t += 60
    new_pushes = sorted(push_times.items(), key=lambda kv: kv[1])
    assert len(new_pushes) == 5, f"应恰好 5 个 lead successor，实际 {len(new_pushes)}"
    # 1) 全部 ≥4h 前 push（本批最后允许时刻 = 15:17）。
    latest_allowed = drain_at - 4 * 3600
    for ref, at in new_pushes:
        assert at <= latest_allowed, f"{ref} pushed at {at} > drain-4h ({latest_allowed})"
    # 2) 相邻 push ≥30min（不再同 tick/24min 连推）。
    push_ts = [at for _ref, at in new_pushes]
    gaps = [b - a for a, b in zip(push_ts, push_ts[1:], strict=False)]
    assert gaps and min(gaps) >= 1800, f"pushed stagger 不足 30min: {gaps}"
    assert max(push_ts) - min(push_ts) >= 4 * 1800, "5 槽应拉开至少 4×30min"
    # 3) successor started/expires 互不相同（leased 起点 = push + queue）。
    started_ts = [at + queue_s for at in push_ts]
    assert len(set(started_ts)) == 5
    expiries = [int(s + ctrl.cfg.session_max_s) for s in started_ts]
    assert len(set(expiries)) == 5
    assert min(
        b - a for a, b in zip(sorted(started_ts), sorted(started_ts)[1:], strict=False)
    ) >= 1800
    # 4) 每个前代都有 lead 交接痕迹与 successor 链接；5 个槽各一个。
    rows = ctrl.store.all()
    linked = []
    for pred in predecessors:
        row = next(r for r in rows if r["id"] == pred["id"])
        assert row["lead_handover_at"] > 0, "票满必须靠提前离场腾票（lead_handover_at）"
        assert row["reclaim_reason"] == "lead_handover_drain"
        assert row["status"] == kl.LEASE_STOPPED
        assert row["successor_needed"] is False
        linked.append(row["lead_successor_ref"])
        assert int(row["lead_remaining_s"]) >= 4 * 3600
    assert len(set(linked)) == 5
    assert {
        int(pred_row["lead_handover_prev_drain_at"])
        for pred_row in rows
        if pred_row.get("lead_handover_prev_drain_at")
    } == {drain_at}, "提前交接前的原 drain_at 必须留档（=19:17）"
    # 5) 快照可核验：lead 策略/告警视野/30min 硬闸都发布出去。
    snap = ctrl.snapshot(now=run_end)
    assert snap["successor_lead"]["anchor"] == "drain_at"
    assert snap["successor_lead"]["effective_s"] == 4 * 3600
    assert snap["successor_lead"]["alert_horizon_s"] == 4 * 3600
    assert snap["stagger"]["min_push_gap_s"] == 1800


def test_batch_proactive_reclaim_off_does_not_reclaim_or_push_healthy_leases(
    tmp_path, capsys
):
    """语义回归：proactive_reclaim 默认 False → 健康租约绝不提前回收（只告警）。"""
    queue_s = 3 * 3600
    started = T0
    drain_at = int(started + 11 * 3600)
    acct = base.make_account(tmp_path, max_concurrent=5, max_starts_per_day=40)
    clock = [started]
    ctrl, api, _ = base.make_ctrl(
        tmp_path,
        [acct],
        clock=lambda: clock[0],
        session_count=lambda rec: 0,
        max_starts=40,
    )
    assert ctrl.cfg.proactive_reclaim is False, "默认不得主动回收"
    ctrl.cfg.provisioning = False
    _seed_queue_samples(ctrl, acct.slug, queue_s)
    predecessors = _seed_batch(ctrl, started=started)
    pushes = len(api.pushed)
    # 跑到 drain 前 1h：票满且 proactive_reclaim 关 → 不 push、不回收。
    for t in range(int(started) + 600, drain_at - 3600, 1800):
        clock[0] = t
        ctrl.reconcile(now=t)
    assert len(api.pushed) == pushes, "票满且未开 proactive_reclaim：不得提前 push"
    for pred in predecessors:
        row = ctrl.store.get(pred["id"])
        assert row["status"] == kl.LEASE_ACTIVE, "健康租约不得被回收"
        assert not row.get("lead_handover_at")
        assert not row.get("stagger_desync_at")
    assert "ALERT successor_lead_short" in capsys.readouterr().err


def test_sim_proactive_reclaim_steady_state_keeps_coverage_with_stagger():
    """36h 仿真（queue 3h、proactive_reclaim 开）：不再整批、min_online≥3、相位不破。"""
    import kaggle_stagger_sim as sim

    queue_s = 3 * 3600
    slots = 5
    tick_s = 600.0
    t0 = 1_800_000_000.0
    result = sim.run_sim(
        hours=36,
        queue_s=queue_s,
        account_slots=slots,
        busy_ratio=0.0,
        legacy=False,
        cold_start_batch=False,
        tick_s=tick_s,
        start_ts=t0,
        proactive_reclaim=True,
    )
    phase_s = kl.stagger_interval_s(slots, kl.SESSION_MAX_S, queue_s)
    summary = sim.summarize(
        result,
        start=t0 + 12 * 3600,
        end=t0 + 36 * 3600,
        min_online=3,
        expected_interval_s=phase_s,
        interval_tolerance=0.05,
        slots=slots,
        tick_s=tick_s,
    )
    assert summary["ticks_with_batch_push"] == 0, summary
    assert summary["min_push_gap_s"] >= 1800, summary
    assert summary["min_push_gap_s"] >= phase_s * 0.95, summary
    assert summary["online_min"] >= 3, summary
