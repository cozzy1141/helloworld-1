#!/usr/bin/env python3
"""Kaggle 2 槽接班流水线 72h 离线回测（不触网、不读 token）。

场景（PLAN 行 61 口径）:
  * 5 个并发槽 = online 目标 3 + 接班流水线 2 槽；
  * 相位目标 = (session_max 12h + queue_est 3.9h) / 5 = 3.18h；
  * 相邻提交硬底默认取账号文件 ``stagger_min_push_gap_s``；可用
    ``--push-gap-h 4`` 叠加 PLAN「提交 <= 1 台/4h」场景；
  * 同一 tick 最多替换 1 个槽（push 与 retire 按槽取并集）；
  * 验收：预热后连续两个周期 min online >= 2 且空窗 = 0。

驱动的是真实的 ``kaggle_lease.KaggleLeaseController.reconcile()``，只把 Kaggle
API 换成内存假实现、时钟按 tick 注入（复用 ``harness/kaggle_stagger_sim.py``）。
不修改任何生产调度参数；账号文件只读取 lease 旋钮，token 字段完全不碰。

用法::

    python3 scripts/kaggle_pipeline_backtest_20261218.py --json
    python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --tick-s 60
    python3 scripts/kaggle_pipeline_backtest_20261218.py --push-gap-h 4 --json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import kaggle_lease as kl  # noqa: E402
import kaggle_stagger_sim as sim  # noqa: E402

ACCOUNTS_FILE = ROOT / "harness" / "kaggle-accounts.json"
PHASE_QUEUE_H = 3.9  # (12h + 3.9h) / 5 = 3.18h


def production_lease_overrides() -> dict[str, Any]:
    """只取账号文件里的 lease 调度旋钮（不读 token 路径/值）。"""
    cfg = json.loads(ACCOUNTS_FILE.read_text())
    lease = cfg.get("lease") or {}
    keep = {
        "stagger_min_push_gap_s",
        "successor_lead_s",
        "successor_lead_min_s",
        "successor_lead_handover",
    }
    return {k: lease[k] for k in keep if k in lease}


def _max_per_tick(items: list[tuple[float, int]]) -> int:
    counts = Counter(ts for ts, _slot in items)
    return max(counts.values()) if counts else 0


def _max_slots_per_tick(items: list[tuple[float, int]]) -> int:
    """同一 tick 内被 push/retire 触及的不同槽数（同槽 push+retire 只算 1）。"""
    by_tick: dict[float, set[int]] = {}
    for ts, slot in items:
        by_tick.setdefault(ts, set()).add(slot)
    return max((len(slots) for slots in by_tick.values()), default=0)


def _max_rolling(items: list[float], window_s: float) -> int:
    """任意窗口 [t, t+window) 内的最大事件数。"""
    ts = sorted(items)
    best = 0
    for t in ts:
        best = max(best, sum(1 for u in ts if t <= u < t + window_s))
    return best


def _windows(
    result: sim.SimResult,
    start: float,
    end: float,
    cycle_s: float,
    min_online: int,
) -> list[dict[str, Any]]:
    """把测量窗口切成整周期，逐周期统计 min online / 空窗 tick。"""
    out: list[dict[str, Any]] = []
    begin = start
    while begin + cycle_s <= end + 1e-9:
        stop = begin + cycle_s
        values = [n for t, n in result.online if begin <= t < stop]
        out.append(
            {
                "start_h": round((begin - start) / 3600.0, 2),
                "end_h": round((stop - start) / 3600.0, 2),
                "min_online": min(values) if values else None,
                "zero_ticks": sum(1 for n in values if n == 0),
                "ok": bool(values)
                and min(values) >= min_online
                and not any(n == 0 for n in values),
            }
        )
        begin = stop
    return out


def run(
    *,
    hours: float,
    warmup_h: float,
    queue_h: float,
    slots: int,
    min_online: int,
    tick_s: float,
    use_account_overrides: bool,
    push_gap_h: float | None,
) -> dict[str, Any]:
    overrides = production_lease_overrides() if use_account_overrides else {}
    if push_gap_h is not None:
        overrides["stagger_min_push_gap_s"] = int(round(push_gap_h * 3600))
    workdir = Path(tempfile.mkdtemp(prefix="kaggle-pipeline-backtest-"))
    os.environ.setdefault("SURVIVAL_LOG_PATH", str(workdir / "survival.jsonl"))
    os.environ.setdefault("SURVIVAL_SESSIONS_PATH", str(workdir / "sessions.jsonl"))

    start_ts = 1_800_000_000.0
    result = sim.run_sim(
        hours=hours,
        queue_s=queue_h * 3600.0,
        account_slots=slots,
        busy_ratio=0.0,
        legacy=False,
        cold_start_batch=False,
        tick_s=tick_s,
        lease_overrides=overrides,
    )
    measure_start = start_ts + warmup_h * 3600.0
    end = start_ts + hours * 3600.0
    phase_s = kl.stagger_interval_s(slots, kl.SESSION_MAX_S, queue_h * 3600.0)
    push_gap_s = float(
        overrides.get("stagger_min_push_gap_s", kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S)
    )
    effective_gap_s = max(phase_s, push_gap_s)
    cycle_s = effective_gap_s * slots
    summary = sim.summarize(
        result,
        start=measure_start,
        end=end,
        min_online=min_online,
        expected_interval_s=phase_s,
        interval_tolerance=0.05,
        slots=slots,
        tick_s=tick_s,
    )

    win = result.window(measure_start, end)
    pushes = [(t, slot) for t, slot in win.pushes]
    retires = [(t, slot) for t, slot, _reason in win.retires]
    touched = pushes + retires
    max_pushes = _max_per_tick(pushes)
    max_retires = _max_per_tick(retires)
    max_slots_replaced = _max_slots_per_tick(touched)
    max_pushes_4h = _max_rolling([t for t, _s in pushes], 4 * 3600.0)
    cycles = _windows(result, measure_start, end, cycle_s, min_online)
    two_cycles = cycles[:2]
    two_cycle_ok = len(two_cycles) == 2 and all(c["ok"] for c in two_cycles)

    lead_s = int(getattr(kl, "DEFAULT_SUCCESSOR_LEAD_S", 0))
    pipeline_slots = math.ceil(lead_s / max(1.0, phase_s))
    checks = {
        "acceptance_two_cycles_min_online": {
            "ok": two_cycle_ok,
            "value": two_cycles,
            "required": f"2 个连续周期 min_online>={min_online} 且空窗=0",
            "cycle_h": round(cycle_s / 3600.0, 2),
        },
        "zero_gap_measure_window": {
            "ok": summary.get("online_zero_hours") == 0.0,
            "value_h": summary.get("online_zero_hours"),
            "required": 0.0,
        },
        "min_online_measure_window": {
            "ok": summary.get("online_min", 0) >= min_online,
            "value": summary.get("online_min"),
            "required": min_online,
        },
        "one_replacement_per_tick": {
            "ok": max_slots_replaced <= 1,
            "max_pushes_per_tick": max_pushes,
            "max_retires_per_tick": max_retires,
            "max_slots_touched_per_tick": max_slots_replaced,
            "required": 1,
        },
        "submit_at_most_one_per_4h": {
            "ok": max_pushes_4h <= 1,
            "max_pushes_in_rolling_4h": max_pushes_4h,
            "required": 1,
        },
        "successor_pipeline_2_slots": {
            "ok": pipeline_slots <= int(getattr(kl, "DEFAULT_SUCCESSOR_SLOTS", 2)),
            "ceil_lead_over_phase": pipeline_slots,
            "successor_slots": int(getattr(kl, "DEFAULT_SUCCESSOR_SLOTS", 2)),
            "lead_h": round(lead_s / 3600.0, 2),
        },
        "no_same_tick_batch_push": summary["checks"]["no_same_tick_batch_push"],
        "phase_cycle_not_faster": summary["checks"]["phase_cycle"],
        "push_gap_floor": summary["checks"]["push_gap_floor"],
    }
    ok = all(bool(c.get("ok")) for c in checks.values())
    return {
        "ok": ok,
        "config": {
            "hours": hours,
            "warmup_h": warmup_h,
            "measured_h": hours - warmup_h,
            "queue_h": queue_h,
            "slots": slots,
            "min_online": min_online,
            "tick_s": tick_s,
            "lease_overrides": overrides,
        },
        "phase_target": {
            "interval_s": int(phase_s),
            "interval_h": round(phase_s / 3600.0, 3),
            "formula": f"(12h + {queue_h}h) / {slots}",
            "push_gap_s": int(push_gap_s),
            "effective_gap_s": int(effective_gap_s),
            "effective_gap_h": round(effective_gap_s / 3600.0, 3),
        },
        "summary": {
            k: summary.get(k)
            for k in (
                "online_min",
                "online_avg",
                "online_max",
                "online_zero_hours",
                "pushes",
                "retires",
                "ticks_with_batch_push",
                "pushes_per_slot",
                "slot_first_push_phase_h",
                "slot_avg_cycle_h",
                "min_push_gap_s",
                "expected_interval_s",
            )
        },
        "checks": checks,
    }


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--hours", type=float, default=72.0)
    p.add_argument("--warmup-h", type=float, default=24.0)
    p.add_argument("--queue-h", type=float, default=PHASE_QUEUE_H)
    p.add_argument("--slots", type=int, default=5)
    p.add_argument("--min-online", type=int, default=2)
    p.add_argument("--tick-s", type=float, default=300.0)
    p.add_argument(
        "--push-gap-h",
        type=float,
        default=None,
        help="相邻提交硬底（小时）；缺省用账号文件值",
    )
    p.add_argument(
        "--no-account-overrides",
        action="store_true",
        help="不套用账号文件的 lease 旋钮（负对照：相位 3.18h、无 4h 提交硬底）",
    )
    p.add_argument("--out", default="", help="把 JSON 结果写入文件")
    p.add_argument("--json", action="store_true", help="只输出 JSON")
    args = p.parse_args(argv)

    report = run(
        hours=args.hours,
        warmup_h=args.warmup_h,
        queue_h=args.queue_h,
        slots=args.slots,
        min_online=args.min_online,
        tick_s=args.tick_s,
        use_account_overrides=not args.no_account_overrides,
        push_gap_h=args.push_gap_h,
    )
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(text + "\n")
    print(text)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
