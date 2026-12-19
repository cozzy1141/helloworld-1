#!/usr/bin/env python3
"""2026-12-15 lead × stagger 根因修复单测（离线、不触网、不读 token）。

复现批次（2026-12-15 09:00 扫描）：06:25 drain 的 5 台队列 167–191min、
successors 直到 05:07–05:31 才被 push（lead ≈0.9h，5 台 24min 内连推，
started/expires 全同），零 stagger；今晚 19:17 drain 后预计再空窗 ≈2h。

覆盖：
1. lead 触发时刻以 ``drain_at`` 为锚（drain 前 ≥4h），自适应 = max(4h, queue p95+1h)；
2. 5 槽 pushed 强制 stagger ≥4h（min_push_gap 硬闸，连 expiry_override 也不破）；
3. ``drain_at - now < 4h`` 且同槽无 starting successor → ALERT + state ``lead_short``；
4. 本批时间线仿真（drain 19:17、queue≈3h）：5 successor 按相位间隔（3h）拉开、
   至多一次 deadline 紧急短 gap、started/expires 互不相同、全程 active 不归零；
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
    """近 7 天实测 queue_latency 样本（生产状态文件常态）。

    历史租约都曾观测到 RUNNING（started/activated 有值）才退成 STOPPED；
    2026-12-15 样本清洗后，只有完成过排队的样本才进 p50/p95 池，种子必须
    带上完成标记，否则会被当删失样本排除。
    """
    for i in range(n or kl.QUEUE_LATENCY_MIN_SAMPLES):
        ctrl.store.upsert(
            {
                "id": f"{account_slug}/history-queue-sample-{i}",
                "account": account_slug,
                "slot": 0,
                "status": kl.LEASE_STOPPED,
                "queue_latency_s": int(queue_s),
                "queue_completed": True,
                "queue_latency_censored": False,
                "started": T0 - 3600 - i - int(queue_s),
                "started_at": T0 - 3600 - i - int(queue_s),
                "activated_at": T0 - 3600 - i - int(queue_s),
                "created": T0 - 3600 - i - int(queue_s),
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
    """不提前、不迟到：drain 前 5.2h 整（+1s）才 push；锚点是 drain_at 不是 expires_at。"""
    acct = base.make_account(tmp_path, max_concurrent=2)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = rec["drain_at"]
    assert anchor == int(T0 + 11 * 3600), "默认 drain_at = started + 11h"
    trigger_at = anchor - kl.SUCCESSOR_LEAD_MIN_S
    pushes = len(api.pushed)
    # drain 前 5.2h+60s：不在窗口（remaining 5.2h+60s > lead 5.2h）。
    ctrl.reconcile(now=trigger_at - 60)
    assert len(api.pushed) == pushes
    # drain 前恰好 5.2h：进窗口 → 必须 push（expiry_override 保覆盖）。
    ctrl.reconcile(now=trigger_at)
    assert len(api.pushed) == pushes + 1, "drain 前 <5.2h 才 push 说明锚点/下限不对"
    pred = ctrl.store.get(rec["id"])
    assert pred["lead_successor_ref"]
    assert pred["lead_lead_s"] == int(5.2 * 3600)
    assert pred["lead_remaining_s"] == int(5.2 * 3600)
    assert pred["lead_successor_at"] == int(trigger_at)
    # 触发点 = drain-5.2h = T0+5.8h，与旧 expires 锚（T0+12h）无关。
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
    # 下限保护：显式写 1h 仍按 5.2h 执行。
    ctrl.cfg.successor_lead_s = 3600
    lead, detail = ctrl._effective_successor_lead_s(T0, ctrl.store.all())
    assert lead == kl.SUCCESSOR_LEAD_MIN_S == int(5.2 * 3600)


# ── 2. 5 槽 pushed 强制 stagger ≥ 4h（滚动 4h<=1 提交） ──────────────────


def test_expiry_override_waits_for_coverage_deadline(tmp_path):
    """相位修复：expiry_override 不再提前放行——deadline 前按相位等，deadline
    时刻才破相位（4h 提交硬底仍作最终安全闸）；满 4h 本身不再是放行时刻。

    2 槽账号相位 8.5h、queue_est 回落默认 5h：deadline =
    drain(T0+11h) - 5h - margin 1h = T0+5h。修复前 T0+1800 就会以
    expiry_override 连推（同步波靠的就是这条），修复后必须等到 T0+5h。
    """
    acct = base.make_account(tmp_path, max_concurrent=2)  # 相位 8.5h > 最晚提交时刻
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    rec = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = rec["drain_at"]
    deadline = anchor - kl.DEFAULT_STAGGER_QUEUE_EST_S - kl.DEFAULT_SUCCESSOR_LEAD_MARGIN_S
    assert deadline == int(T0 + 5 * 3600)
    assert kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S == 4 * 3600
    # deadline 前不得破相位（phase_pace 等 deadline）；2 槽相位 8.5h 仍主导。
    for now in (T0 + 600, T0 + 1800, deadline - 60):
        allowed, gate = ctrl._stagger_gate(
            acct, 1, now, ctrl.store.all(), expiry_override=anchor
        )
        assert not allowed, (now, gate)
        assert gate["reason"] == "phase_pace", gate
        assert gate["next_allowed_at"] == int(deadline), gate
    # deadline 时刻：expiry_override 放行保覆盖。
    allowed, gate = ctrl._stagger_gate(
        acct, 1, deadline, ctrl.store.all(), expiry_override=anchor
    )
    assert allowed, gate
    assert gate["reason"] == "expiry_override"


def test_min_push_gap_waits_and_stamps_state(tmp_path):
    """lead 窗口与别的 push 撞在同一 4h 内：gate 挡住并留审计，到点立刻推。"""
    acct = base.make_account(tmp_path, max_concurrent=3)
    ctrl, api, _ = base.make_ctrl(tmp_path, [acct])
    ctrl.cfg.provisioning = False
    pred = base._active_lease_in_slot(ctrl, 0, started=T0)
    anchor = pred["drain_at"]
    trigger_at = int(anchor - kl.SUCCESSOR_LEAD_MIN_S)
    # 10min 前刚有别的 push 用了这个账号的相位窗口（如 ensure_pool/覆盖补槽）。
    other = ctrl._start_lease(acct, trigger_at - 600, slot=1)
    assert other is not None
    api.statuses[other["ref"]] = "queued"
    pushes = len(api.pushed)
    ctrl.reconcile(now=trigger_at)
    assert len(api.pushed) == pushes, "4h 内不得连推（即使 lead 窗口已到）"
    row = ctrl.store.get(pred["id"])
    assert row["lead_successor_stagger_reason"] == "min_push_gap"
    assert row["lead_successor_stagger_next_at"] == int(trigger_at - 600 + 4 * 3600)
    assert row["lead_successor_gap_wait_s"] == 4 * 3600 - 600
    waited = [
        r
        for r in ctrl.snapshot(now=trigger_at)["leases"]
        if r["id"] == pred["id"]
    ][0]
    assert waited["stagger_wait_reason"] == "min_push_gap"
    # 满 4h：立刻放行（不额外等一个相位）。
    ctrl.reconcile(now=trigger_at - 600 + 4 * 3600 + 1)
    assert len(api.pushed) == pushes + 1
    assert ctrl.store.get(pred["id"])["lead_successor_ref"]


# ── 3. alert：drain_at-now < 5.2h 且同槽无 starting successor ──────────────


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
    # drain-5h11m：进入 5.2h 告警视野。
    now = anchor - kl.SUCCESSOR_LEAD_MIN_S + 60
    fired = ctrl._alert_lead_horizon(now)
    err = capsys.readouterr().err
    assert fired == 1
    assert "ALERT successor_lead_short" in err
    assert "reason=drain_horizon_no_successor" in err
    row = [r for r in ctrl.snapshot(now=now)["leases"] if r["id"] == rec["id"]][0]
    assert row["lead_short"] is True, "state 必须能直接判（lead_short）"
    assert row["drain_in_s"] == int(5.2 * 3600) - 60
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
    # drain-5.2h-60s：还没进 5.2h 视野 → 不告警。
    far = anchor - kl.SUCCESSOR_LEAD_MIN_S - 60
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


def test_batch_20261215_timeline_successors_spaced_by_phase_interval(
    tmp_path,
):
    """本批时间线（2026-12-15 相位修复后语义）：5 台 08:17 started / 19:17 drain，
    queue≈3h，无会话空闲槽。同步波不再以 30min 间隔整批复制：

    * 4h 提交硬底主导：11.5h 批次窗口内恰好 3 个 successor，间隔 ≥4h，
      不再出现旧的 30min 连推；未轮到接班的前代留作备用。
    * 全程 active 不归零；successor started/expires 互不相同；
    * 波次触发按阶梯提前：首推发生在 drain - lead - interval*(n-1) 处，
      首个前代的 lead_wave_* 审计字段留档该阶梯。
    * 注：proactive_reclaim 开且 queue=3h 时，旧 11h 主动排空会造成 1h 缺口
      （4 个旋转槽均值 4×11/16=2.75、min=2）。2026-12-18 修复后，主动排空
      不得把在线数打到 min_online=3 以下：前代保留到 successor 接班或 12h
      自然到期，稳态在线恒为 3。
    """
    queue_s = 3 * 3600
    started = T0  # 08:17
    drain_at = int(started + 11 * 3600)  # 19:17
    phase_s = kl.stagger_interval_s(5, kl.SESSION_MAX_S, queue_s)
    assert phase_s == 3 * 3600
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
    online_min = 99
    run_start = started + 10 * 60
    run_end = drain_at + 30 * 60
    tick_s = 300.0
    t = run_start
    while t <= run_end:
        clock[0] = t
        for ref, at in list(push_times.items()):
            if api.statuses.get(ref) == "queued" and t >= at + queue_s:
                api.statuses[ref] = "running"
        snap = ctrl.reconcile(now=t)
        online_min = min(
            online_min,
            sum(1 for r in snap["leases"] if r["status"] == kl.LEASE_ACTIVE),
        )
        for spec, _env in api.pushed:
            if spec.ref not in push_times and spec.ref not in {
                r["ref"] for r in predecessors
            }:
                push_times[spec.ref] = t
        t += tick_s
    new_pushes = sorted(push_times.items(), key=lambda kv: kv[1])
    assert len(new_pushes) == 3, f"4h 硬底下 11.5h 窗口应恰好 3 个 successor，实际 {len(new_pushes)}"
    push_ts = [at for _ref, at in new_pushes]
    gaps = [b - a for a, b in zip(push_ts, push_ts[1:], strict=False)]
    assert gaps and min(gaps) >= kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S, (
        f"pushed stagger 不足 4h: {gaps}"
    )
    assert all(g >= kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S * 0.999 for g in gaps)
    assert max(push_ts) - min(push_ts) >= 2 * kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S, gaps
    # 阶梯触发点 drain-lead-4*phase 落在种子起点之前，故首推被夹在第一个 tick，
    # 但必须远早于单槽窗口 drain-5.2h（这里首推在 run_start=T0+10min）。
    assert push_ts[0] <= drain_at - kl.SUCCESSOR_LEAD_MIN_S, push_ts
    assert online_min >= 3, "主动排空不得把在线数打到 min_online=3 以下"
    started_ts = [at + queue_s for at in push_ts]
    assert len(set(started_ts)) == len(new_pushes)
    expiries = [int(s_ + ctrl.cfg.session_max_s) for s_ in started_ts]
    assert len(set(expiries)) == len(new_pushes)
    rows = ctrl.store.all()
    linked = []
    for pred in predecessors:
        row = next(r for r in rows if r["id"] == pred["id"])
        if row.get("lead_handover_at"):
            assert row["reclaim_reason"] == "lead_handover_drain"
            assert row["status"] == kl.LEASE_STOPPED
            assert row["successor_needed"] is False
            linked.append(row["lead_successor_ref"])
    new_refs = {ref for ref, _at in new_pushes}
    # 其余新推可由 proactive desync drain 腾出的空槽直接补位（ensure_pool），
    # 不要求全部走 lead_handover；但所有 handover 必须对应真实新推。
    assert 2 <= len(linked) <= len(new_pushes), (
        f"handover 数异常: linked={linked} new={new_refs}"
    )
    assert set(linked).issubset(new_refs)
    first_row = next(r for r in rows if r.get("lead_wave_slots") == 5)
    assert first_row["lead_wave_interval_s"] == int(phase_s)
    assert first_row["lead_wave_ladder_s"] == int(phase_s * 4)
    assert {
        int(pred_row["lead_handover_prev_drain_at"])
        for pred_row in rows
        if pred_row.get("lead_handover_prev_drain_at")
    } == {drain_at}, "提前交接前的原 drain_at 必须留档（=19:17）"
    snap = ctrl.snapshot(now=run_end)
    assert snap["successor_lead"]["anchor"] == "drain_at"
    assert snap["successor_lead"]["effective_s"] == kl.SUCCESSOR_LEAD_MIN_S
    assert snap["successor_lead"]["alert_horizon_s"] == kl.DEFAULT_SUCCESSOR_LEAD_ALERT_HORIZON_S
    assert snap["stagger"]["min_push_gap_s"] == kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S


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
    """36h 仿真（queue 3h、proactive_reclaim 开）：4h 硬底下 4 槽轮转、min_online≥3、不整批。"""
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
    phase_s = max(
        kl.stagger_interval_s(slots, kl.SESSION_MAX_S, queue_s),
        float(kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S),
    )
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
    assert summary["min_push_gap_s"] >= kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S, summary
    assert summary["min_push_gap_s"] >= phase_s * 0.95, summary
    assert summary["max_pushes_in_rolling_4h"] <= 1, summary
    assert summary["online_min"] >= 3, summary
    assert summary["ok"], summary
    assert len(summary["pushes_per_slot"]) == 4, "4h 硬底下只轮转 4/5 槽，第 5 槽备用"
    cycles = [c for c in summary["slot_avg_cycle_h"].values() if c is not None]
    assert cycles, summary["slot_avg_cycle_h"]
    for cycle in cycles:
        assert abs(cycle - 16.0) <= 16.0 * 0.05, summary["slot_avg_cycle_h"]
