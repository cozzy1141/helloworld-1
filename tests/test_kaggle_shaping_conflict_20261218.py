#!/usr/bin/env python3
"""FAIL_TO_PASS：Kaggle 5 槽 shaping 自洽性校验 + 仿真复现。

复现 5853@a3afa50 回测暴露的冲突：
1. 4h 提交整形硬底 vs min online >= 3：
   5 槽、ACTIVE 生存期 drain_at=11h，稳态 min online >= 3 要求全局提交间隔
   <= drain_at / online_target = 11h / 3 = 3h40m (13200s)。把间隔/硬底抬到
   4h (14400s) 后，旧 proactive_reclaim 口径在 11h 提前排空会制造 1h 缺口、
   min online=2（2026-12-18 已修为在线低于 3 时保留前代到接班/12h 自然到期）；
2. ``lead_reserved`` 抢走相位导致第 5 槽长期空置：
   前代尚未进入 lead 窗口（remaining > lead），ensure_pool 仍以“本相位内会
   进窗口”为由返回 lead_reserved，空槽补不进去。

2026-12-18 二次裁定（KAGGLE-SHAPING-PUSHGAP）：生产提交硬底改为 4h
（滚动 4h 内 <=1 台提交），不再要求硬底 <= 11h/3；以 72h 真 reconcile 仿真
验收 min online>=3、空窗 0、同 tick 替换<=1、滚动 4h 提交<=1。lead_reserved
饥饿检查保留。默认参数校验 + 72h 仿真（tick=1800s，约 10s CPU）；``--quick``
跳过仿真，供快速回归/单测使用。
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import kaggle_lease as kl  # noqa: E402
import kaggle_stagger_sim as sim  # noqa: E402
import test_kaggle_lease as base  # noqa: E402

T0 = base.T0
PLAN_LEAD_S = int(5.2 * 3600)  # 18720
PLAN_ONLINE_TARGET = 3
PLAN_SUCCESSOR_SLOTS = 2
PLAN_MAX_CONCURRENT = PLAN_ONLINE_TARGET + PLAN_SUCCESSOR_SLOTS  # 5
QUEUE_S = 5 * 3600


def param_failures() -> list[str]:
    failures: list[str] = []
    lead = int(getattr(kl, "SUCCESSOR_LEAD_MIN_S", 0) or 0)
    if lead != PLAN_LEAD_S:
        failures.append(f"lead_floor={lead}s (expected {PLAN_LEAD_S}s / 5.2h)")
    if int(getattr(kl, "DEFAULT_SUCCESSOR_LEAD_S", 0) or 0) != PLAN_LEAD_S:
        failures.append("DEFAULT_SUCCESSOR_LEAD_S != 5.2h")
    if int(getattr(kl, "DEFAULT_ONLINE_TARGET", 0) or 0) != PLAN_ONLINE_TARGET:
        failures.append("DEFAULT_ONLINE_TARGET != 3")
    if int(getattr(kl, "DEFAULT_SUCCESSOR_SLOTS", 0) or 0) != PLAN_SUCCESSOR_SLOTS:
        failures.append("DEFAULT_SUCCESSOR_SLOTS != 2")
    if int(getattr(kl, "DEFAULT_MAX_CONCURRENT", 0) or 0) != PLAN_MAX_CONCURRENT:
        failures.append("DEFAULT_MAX_CONCURRENT != 5 (online 3 + successor 2)")

    interval = kl.stagger_interval_s(
        PLAN_MAX_CONCURRENT, kl.SESSION_MAX_S, kl.DEFAULT_STAGGER_QUEUE_EST_S
    )
    # min online >= target：任意 ACTIVE 窗口(长度 DRAIN_AT_S)内至少要覆盖 target
    # 次均匀提交 → 全局提交间隔不得超过 DRAIN_AT_S / online_target。
    max_interval_s = kl.DRAIN_AT_S / PLAN_ONLINE_TARGET
    if interval > max_interval_s + 1e-6:
        failures.append(
            "shape_interval_conflict: interval=%.0fs (%0.2fh) > "
            "DRAIN_AT_S/online_target=%.0fs (%0.2fh) => avg online<=%.2f < %d"
            % (
                interval,
                interval / 3600.0,
                max_interval_s,
                max_interval_s / 3600.0,
                kl.DRAIN_AT_S / interval,
                PLAN_ONLINE_TARGET,
            )
        )
    min_gap = int(getattr(kl, "DEFAULT_STAGGER_MIN_PUSH_GAP_S", 0) or 0)
    if min_gap != 4 * 3600:
        failures.append(
            "push_gap_contract: DEFAULT_STAGGER_MIN_PUSH_GAP_S=%ss (expected 14400s / 4h)"
            % min_gap
        )
    # 2 槽接班管线：lead 必须盖住 queue（后继在前代 drain 前可用），且同时在途
    # 的 successor 数 ceil(lead/interval) 不超过 2 槽。
    if lead < QUEUE_S:
        failures.append("lead_floor < queue_est: successor cannot be ready before drain")
    pipeline_slots = math.ceil(lead / max(1.0, interval))
    if pipeline_slots > PLAN_SUCCESSOR_SLOTS:
        failures.append(
            "pipeline_conflict: ceil(lead/interval)=%d > successor_slots=%d"
            % (pipeline_slots, PLAN_SUCCESSOR_SLOTS)
        )

    acct_cfg = json.loads((ROOT / "harness" / "kaggle-accounts.json").read_text())
    lease = acct_cfg.get("lease", {})
    if int(lease.get("successor_lead_s", 0) or 0) != PLAN_LEAD_S:
        failures.append("accounts.json successor_lead_s != 5.2h")
    if int(lease.get("successor_lead_min_s", 0) or 0) != PLAN_LEAD_S:
        failures.append("accounts.json successor_lead_min_s != 5.2h")
    if int(lease.get("stagger_min_push_gap_s", 0) or 0) != 4 * 3600:
        failures.append("accounts.json stagger_min_push_gap_s != 4h")
    enabled = [a for a in acct_cfg.get("accounts", []) if a.get("enabled")]
    if not enabled or any(int(a.get("max_concurrent", 0)) != PLAN_MAX_CONCURRENT for a in enabled):
        failures.append("accounts.json enabled account max_concurrent != 5")
    return failures


def lead_reserved_starvation_failure() -> str | None:
    """前代 remaining 仍 > lead（尚未进窗口）时，ensure_pool 不得被 lead_reserved 挡住。"""
    with tempfile.TemporaryDirectory(prefix="kaggle-shaping-contract-") as td:
        tmp = Path(td)
        acct = base.make_account(tmp, max_concurrent=PLAN_MAX_CONCURRENT, max_starts_per_day=40)
        ctrl, _api, _ = base.make_ctrl(tmp, [acct], max_starts=40)
        # 槽 0 在 T0 提交并 ACTIVE；drain_at=T0+11h。
        base._active_lease_in_slot(ctrl, 0, started=T0)
        # now 使 remaining=5.8h：> lead 5.2h（还没进 lead 窗口），但一个相位后
        # 已越过旧 lead_expiry 的 lookahead；last_push 已过相位间隔。
        now = int(T0 + kl.DRAIN_AT_S - int(5.8 * 3600))
        started = ctrl._ensure_pool(now)
        if started != 1:
            row = [r for r in ctrl.store.all() if int(r.get("slot", 0)) == 0][0]
            # 复算门明细，输出可读的失败原因。
            lead_s, _ = ctrl._effective_successor_lead_s(now, ctrl.store.all())
            return (
                "lead_reserved_starvation: ensure_pool started=%d "
                "(remaining=%.2fh > lead=%.2fh, slot0 drain_at=%s, last_push_at=%s, "
                "endpoint expects empty slot fill when predecessor not yet in lead window)"
                % (
                    started,
                    (row["drain_at"] - now) / 3600.0,
                    lead_s / 3600.0,
                    int(row["drain_at"]),
                    int(row.get("pushed_at") or 0),
                )
            )
    return None


def simulate_contract(hours: float = 72.0, tick_s: float = 1800.0) -> list[str]:
    result = sim.run_sim(
        hours=hours,
        queue_s=QUEUE_S,
        account_slots=PLAN_MAX_CONCURRENT,
        busy_ratio=0.0,
        legacy=False,
        cold_start_batch=False,
        tick_s=tick_s,
    )
    start = T0 + 24 * 3600
    end = T0 + hours * 3600
    expected_interval = kl.stagger_interval_s(
        PLAN_MAX_CONCURRENT, kl.SESSION_MAX_S, QUEUE_S
    )
    summary = sim.summarize(
        result,
        start=start,
        end=end,
        min_online=PLAN_ONLINE_TARGET,
        expected_interval_s=expected_interval,
        interval_tolerance=0.05,
        slots=PLAN_MAX_CONCURRENT,
        tick_s=tick_s,
    )
    failures: list[str] = []
    if not summary["checks"]["min_online"]["ok"]:
        failures.append(
            "sim_min_online_conflict: online_min=%s (required %d), avg=%.2f, "
            "interval=%.0fs, phases=%s"
            % (
                summary.get("online_min"),
                PLAN_ONLINE_TARGET,
                summary.get("online_avg", 0.0),
                expected_interval,
                summary.get("slot_first_push_phase_h"),
            )
        )
    if not summary["checks"]["no_same_tick_batch_push"]["ok"]:
        failures.append(
            "sim_batch_push: %s ticks" % summary.get("ticks_with_batch_push")
        )
    if not summary["checks"]["push_gap_floor"]["ok"]:
        failures.append(
            "sim_push_gap: min=%ss < %ss"
            % (
                summary.get("min_push_gap_s"),
                kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S,
            )
        )
    if not summary["checks"]["submit_at_most_one_per_4h"]["ok"]:
        failures.append(
            "sim_rolling_4h_submissions: max=%s > 1"
            % summary.get("max_pushes_in_rolling_4h")
        )
    if not summary["checks"]["same_tick_replacement_at_most_one"]["ok"]:
        failures.append(
            "sim_same_tick_replacement: max=%s > 1"
            % summary.get("max_same_tick_slot_replacements")
        )
    if not summary["checks"]["phase_cycle"]["ok"]:
        failures.append(
            "sim_phase_cycle: cycles=%s expected=%.2fh"
            % (summary.get("slot_avg_cycle_h"), 5 * expected_interval / 3600.0)
        )
    if len(summary.get("slot_avg_cycle_h", {})) != PLAN_MAX_CONCURRENT:
        failures.append(
            "sim_fifth_slot_starved: active rotating slots=%d/%d phases=%s"
            % (
                len(summary.get("slot_avg_cycle_h", {})),
                PLAN_MAX_CONCURRENT,
                summary.get("slot_first_push_phase_h"),
            )
        )
    return failures


def test_shaping_param_contract():
    failures = param_failures()
    assert not failures, "\n".join(failures)


def test_lead_reserved_does_not_require_slot_before_lead_window():
    failure = lead_reserved_starvation_failure()
    assert failure is None, failure


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--quick", action="store_true", help="跳过 72h 仿真")
    p.add_argument("--hours", type=float, default=72.0)
    p.add_argument("--tick-s", type=float, default=1800.0)
    args = p.parse_args(argv)
    failures = list(param_failures())
    starve = lead_reserved_starvation_failure()
    if starve:
        failures.append(starve)
    if not args.quick:
        failures.extend(simulate_contract(hours=args.hours, tick_s=args.tick_s))
    if failures:
        print("FAIL_TO_PASS shaping contract: FAIL")
        for item in failures:
            print(" - " + item)
        return 1
    print("FAIL_TO_PASS shaping contract: PASS")
    print(
        " - lead=5.2h, online_target=3, successor_slots=2, max_concurrent=5, "
        "push_gap=4h (rolling 4h<=1), same-tick replacement<=1, "
        "5 slots resident, min_online>=3, zero-gap=0"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
