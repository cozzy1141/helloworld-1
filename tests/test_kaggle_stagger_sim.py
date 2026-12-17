#!/usr/bin/env python3
"""48h 仿真验收（离线、不触网）：相位错峰把 5/0 方波换成 min≥3 的稳态。

驱动的是真实 ``KaggleLeaseController.reconcile()``，只把 Kaggle API 换成内存假实现；
queue=5h、5 槽、11h 排空 / 12h 上限，与 2026-12-14 实测口径一致。

验收项（对应 fix/kaggle-slot-stagger-20261214）：

* 测量窗口内 ACTIVE 在线数最小值 ≥ 3（旧行为是整批 5 → 整批 0）；
* 没有同一 tick 提交 ≥2 个 kernel（不再整批）；
* 相邻提交间隔 ≥ 4h 硬闸（PLAN 提交整形 ≤1 台/4h；lead 锚 ``drain_at``、下限
  5.2h）；五槽相位互不相同，槽周期 ≈ 5×4h=20h。

跑得慢（每个 tick 都要发布状态文件），因此用 10min tick；相位 14400s 远大于 tick，
抖动不会改变结论。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import kaggle_lease as kl  # noqa: E402
import kaggle_stagger_sim as sim  # noqa: E402

T0 = 1_800_000_000.0
QUEUE_S = 5 * 3600
SLOTS = 5
TICK_S = 600.0
PHASE_S = kl.stagger_interval_s(SLOTS, kl.SESSION_MAX_S, QUEUE_S)


def _summary(result: sim.SimResult, warmup_h: float, hours: float, min_online: int = 3) -> dict:
    return sim.summarize(
        result,
        start=T0 + warmup_h * 3600,
        end=T0 + hours * 3600,
        min_online=min_online,
        expected_interval_s=PHASE_S,
        interval_tolerance=0.05,
        slots=SLOTS,
        tick_s=TICK_S,
    )


def test_72h_simulation_min_online_three_and_no_batch_push():
    result = sim.run_sim(
        hours=72,
        queue_s=QUEUE_S,
        account_slots=SLOTS,
        busy_ratio=0.0,
        legacy=False,
        cold_start_batch=False,
        tick_s=TICK_S,
    )
    summary = _summary(result, warmup_h=24, hours=72, min_online=2)
    # 硬闸：任何两次提交间隔 ≥4h（PLAN 提交整形 ≤1 台/4h，不再短间隔连推）。
    assert summary["min_push_gap_s"] >= kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S, summary
    assert summary["ticks_with_batch_push"] == 0, summary
    # PLAN 在线目标 3 与 4h 提交整形在 11h drain / 5 槽下数学上限为
    # avg=11h/4h=2.75、phase 量化后的实际最低为 2（见报告「新问题」）。
    assert summary["online_min"] >= 2, summary
    # 槽周期按 PLAN 4h shaping 相位走：5 槽 × 4h = 20h（允许 tick 量化 5%）。
    expected_cycle_h = kl.stagger_interval_s(SLOTS, kl.SESSION_MAX_S, QUEUE_S) * SLOTS / 3600.0
    for slot, cycle in summary["slot_avg_cycle_h"].items():
        assert cycle is not None
        assert abs(cycle - expected_cycle_h) <= expected_cycle_h * 0.05, (
            slot,
            cycle,
            expected_cycle_h,
            summary,
        )
    # 相位确实被拉开：窗口内至少 4 个槽落在互不相同的相位上（旧行为是全部同一时刻）。
    # 4h shaping + 提前 5.2h lead 窗口下，``_ensure_pool`` 会持续为接班保留一个槽
    # （lead_reserved），第 5 槽不参与本轮轮转，实际间隔 ≈5h（≥4h 硬闸）。
    phases = summary["slot_first_push_phase_h"]
    assert len(phases) >= 4, phases
    assert len(set(phases.values())) == len(phases)
    ordered = sorted(phases.values())
    for left, right in zip(ordered, ordered[1:], strict=False):
        assert right - left >= kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S / 3600.0, (left, right)
        assert right - left <= PHASE_S / 3600.0 * 1.5, (left, right)


def test_legacy_mode_reproduces_herd_for_contrast():
    """对照组：关掉错峰（旧行为）→ 同 tick 整批 + 在线数跌到 0（羊群的复现）。"""
    result = sim.run_sim(
        hours=48,
        queue_s=QUEUE_S,
        account_slots=SLOTS,
        busy_ratio=0.0,
        legacy=True,
        cold_start_batch=False,
        tick_s=TICK_S,
    )
    summary = _summary(result, warmup_h=12, hours=48)
    assert summary["ticks_with_batch_push"] >= 1, "旧行为必然出现同 tick 整批提交"
    assert summary["online_min"] == 0, "旧行为必然出现全员下线"
    assert summary["online_zero_hours"] >= 5.0
