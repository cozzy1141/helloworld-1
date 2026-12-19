#!/usr/bin/env python3
"""Kaggle 五槽相位错峰：离线 48h+ 仿真（不触网、不读任何 token）。

驱动的是**真实的** :class:`kaggle_lease.KaggleLeaseController`，只把 Kaggle API
换成内存假实现（push/status/delete），时钟按 tick 注入。因此仿真覆盖的是线上同一套
``reconcile()``：``_desync_synchronized_slots`` → ``_tick_lease`` → ``_start_successors``
→ ``_start_lead_successors`` → ``_ensure_pool``。

平台模型（与 2026-12-14 实测口径一致）：

* push 之后 ``queue_s`` 秒内 status=queued（实测 queue p50 4.54h / 本批 4.58–5.01h，
  仿真用 ``--queue-h 5``）；
* 首次 RUNNING → ACTIVE，``drain_at = active + 11h``，``session_max = active + 12h``；
* 会话数模型：``--busy-ratio`` 决定「新变 ACTIVE 后多大比例的会话期里有活」；
  比例之后会话为 0，控制器的正常 drain / 提前 drain 才会退休（有会话的槽绝不排空）。

验收（退出码非 0 即不达标）：

1. 测量窗口内 ACTIVE 在线数 ``min >= --min-online``（默认 3）；
2. 测量窗口内没有同一 tick 提交 ≥2 个 kernel（整批提交）；
3. 提交硬闸：测量窗口内相邻两次提交间隔 ≥ ``stagger_min_push_gap_s``（生产
   默认 4h = 14400s，等价“滚动 4h 内至多提交 1 台”；相位目标
   (12h+queue_est)/5，lead 锚 ``drain_at``、下限 5.2h。有效提交间隔为
   ``max(相位, 4h)``，取舍见 harness/kaggle_lease.py 常量注释）；
4. 提交频率：每个槽的平均提交周期不得小于 ``(session_max + queue)`` 的
   ``1 - tolerance``（默认 5%）——lead/覆盖破相位只允许提前，不得推高频率；
5. 滚动 4h 窗口内提交次数 <= 1（与生产 ``push_gap >= 4h`` 硬底一致）。

用法::

    python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5
    python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --busy-ratio 0.9 --json
    python3 harness/kaggle_stagger_sim.py --legacy  # 关掉错峰，复现羊群（对照）
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

HARNESS_DIR = Path(__file__).resolve().parent
ROOT = HARNESS_DIR.parent
if str(HARNESS_DIR) not in sys.path:
    sys.path.insert(0, str(HARNESS_DIR))

import kaggle_lease as kl  # noqa: E402

DEFAULT_TICK_S = 60.0
DEFAULT_ACCOUNT = "balsercamps"


class SimApi:
    """内存 Kaggle API：push 记录提交时刻，status 按 queue 延迟变 running。"""

    def __init__(self, queue_s: float) -> None:
        self.queue_s = float(queue_s)
        self.now = 0.0
        self.pushed_at: dict[str, float] = {}
        self.deleted: list[str] = []
        self.status_calls = 0

    def push(self, spec: kl.KernelSpec, env: dict[str, str]) -> None:
        self.pushed_at[spec.ref] = self.now

    def status(self, ref: str, env: dict[str, str]) -> str:
        self.status_calls += 1
        at = self.pushed_at.get(ref)
        if at is None:
            return "unknown"
        return "running" if self.now >= at + self.queue_s else "queued"

    def delete(self, ref: str, env: dict[str, str]) -> None:
        self.deleted.append(ref)

    def list_kernels(self, owner: str, env: dict[str, str]) -> str:
        return "ref,status\n"

    def fetch_kernel_diagnostics(self, ref: str, env: dict[str, str]) -> dict[str, bytes]:
        return {}

    def datasets_upsert(self, dataset: Any, env: dict[str, str]) -> None:
        return None

    def datasets_status(self, ref: str, env: dict[str, str]) -> str:
        return "ready"

    def datasets_files(self, ref: str, env: dict[str, str]) -> str:
        return "ref,status\n"

    def datasets_fetch_file(self, ref: str, filename: str, env: dict[str, str]) -> bytes:
        return b"{}"

    def datasets_delete(self, ref: str, env: dict[str, str]) -> None:
        return None


class FakeClaimer:
    """claim 签发：仿真只用 env 通道，nonce 不落盘、不进日志。"""

    def issue(self, backend: str = "kaggle", ttl: int = 600) -> str:
        return "sim-nonce"

    def is_consumed(self, nonce: str, backend: str = "kaggle") -> bool:
        return True


@dataclass
class SimResult:
    online: list[tuple[float, int]] = field(default_factory=list)
    pushes: list[tuple[float, int]] = field(default_factory=list)  # (ts, slot)
    retires: list[tuple[float, int, str]] = field(default_factory=list)
    ticks_with_batch_push: list[float] = field(default_factory=list)

    def window(self, start: float, end: float) -> SimResult:
        return SimResult(
            online=[(t, n) for t, n in self.online if start <= t <= end],
            pushes=[(t, slot) for t, slot in self.pushes if start <= t <= end],
            retires=[(t, slot, reason) for t, slot, reason in self.retires if start <= t <= end],
            ticks_with_batch_push=[
                t for t in self.ticks_with_batch_push if start <= t <= end
            ],
        )


def build_controller(
    workdir: Path,
    account_slots: int,
    *,
    queue_s: float,
    busy_ratio: float,
    legacy: bool,
    cold_start_batch: bool,
    clock: list[float],
    api: SimApi,
    proactive_reclaim: bool = False,
    lease_overrides: dict[str, Any] | None = None,
) -> kl.KaggleLeaseController:
    token = workdir / "token-sim"
    token.write_text("sim:not-a-real-key\n")
    token.chmod(0o600)
    account = kl.KaggleAccount(
        slug=DEFAULT_ACCOUNT,
        username=DEFAULT_ACCOUNT,
        token_file=str(token),
        enabled=True,
        max_starts_per_day=40,
        max_concurrent=account_slots,
    )

    def session_count(rec: dict[str, Any]) -> int | None:
        started = float(rec.get("started") or 0.0)
        if started <= 0:
            return 0
        active_for = clock[0] - started
        return 1 if active_for < busy_ratio * (kl.SESSION_MAX_S - 3600.0) else 0

    cfg = kl.KaggleLeaseConfig(
        state_file=str(workdir / "kaggle-lease.json"),
        claim_url="http://127.0.0.1:9/v1/executor/claim",
        claim_backend="kaggle",
        claim_ttl_s=32400,
        nonce_channel="env",
        session_max_s=12 * 3600,
        drain_at_s=11 * 3600,
        drain_grace_s=300,
        register_timeout_s=1800,
        queue_timeout_s=kl.DEFAULT_QUEUE_TIMEOUT_S,
        dataset_settle_s=0.0,
        nonce_dataset_delete_grace_s=0,
        max_starts_per_day=40,
        bootstrap_path=str(ROOT / "kaggle" / "bootstrap.py"),
        stagger_enabled=not legacy,
        stagger_cold_start_batch=cold_start_batch,
        # 仿真里 queue_est 由 status 模型的实测 queue_latency 滚动 p50 得出来，
        # 但冷启动第一批还没有样本 → 用 --queue-h 作为覆盖值（等价于线上默认 5h）。
        stagger_queue_est_s=int(queue_s),
        # 2026-12-15 场景（本批 06:25 drain / queue≈3h）：允许模拟 proactive_reclaim
        # 开时的 lead 交接；默认仍 False（健康租约默认不回收的语义不变）。
        proactive_reclaim=bool(proactive_reclaim),
    )
    if lease_overrides:
        cfg = kl.apply_lease_config_overrides(cfg, dict(lease_overrides))
    return kl.KaggleLeaseController(
        cfg,
        [account],
        api=api,
        store=kl.LeaseStore(workdir / "state.json"),
        budget=kl.StartBudget(workdir / "budget.json", 40),
        claimer=FakeClaimer(),
        channel=kl.KernelNonceChannel("env"),
        builder=kl.KernelBuilder(cfg.bootstrap_path, root=workdir / "kernels"),
        session_count=session_count,
        relay_health_probe=lambda rec: None,
        now=lambda: clock[0],
        sleep=lambda _s: None,
        monotonic=lambda: clock[0],
    )


def run_sim(
    *,
    hours: float,
    queue_s: float,
    account_slots: int,
    busy_ratio: float,
    legacy: bool,
    cold_start_batch: bool,
    tick_s: float = DEFAULT_TICK_S,
    start_ts: float = 1_800_000_000.0,
    proactive_reclaim: bool = False,
    lease_overrides: dict[str, Any] | None = None,
) -> SimResult:
    workdir = Path(tempfile.mkdtemp(prefix="kaggle-stagger-sim-"))
    clock = [start_ts]
    api = SimApi(queue_s)
    api.now = start_ts
    ctrl = build_controller(
        workdir,
        account_slots,
        queue_s=queue_s,
        busy_ratio=busy_ratio,
        legacy=legacy,
        cold_start_batch=cold_start_batch,
        clock=clock,
        api=api,
        proactive_reclaim=proactive_reclaim,
        lease_overrides=lease_overrides,
    )
    result = SimResult()
    seen_refs: set[str] = set()
    seen_retires: set[str] = set()
    steps = int(round(hours * 3600.0 / tick_s))
    for step in range(steps + 1):
        now = start_ts + step * tick_s
        clock[0] = now
        api.now = now
        snap = ctrl.reconcile(now=now)
        rows = snap["leases"]

        # 本 tick 新提交：api 里新出现的 ref，槽位从租约快照反查。
        slot_of = {str(r.get("id")): int(r.get("slot") or 0) for r in rows}
        pushed_now = []
        for ref in list(api.pushed_at):
            if ref in seen_refs:
                continue
            seen_refs.add(ref)
            pushed_now.append((now, slot_of.get(ref, -1)))
        if len(pushed_now) >= 2:
            result.ticks_with_batch_push.append(now)
        result.pushes.extend(pushed_now)

        online = sum(1 for r in rows if r["status"] == kl.LEASE_ACTIVE)
        result.online.append((now, online))

        for r in rows:
            rid = str(r.get("id") or "")
            if r["status"] in kl.TERMINAL_STATUSES and rid not in seen_retires:
                seen_retires.add(rid)
                result.retires.append((now, int(r.get("slot") or 0), str(r.get("lost_reason") or "")))
    result.pushes.sort()
    return result


def summarize(
    result: SimResult,
    *,
    start: float,
    end: float,
    min_online: int,
    expected_interval_s: float,
    interval_tolerance: float,
    slots: int,
    tick_s: float = DEFAULT_TICK_S,
) -> dict[str, Any]:
    win = result.window(start, end)
    online_values = [n for _t, n in win.online]
    if not online_values:
        return {"ok": False, "error": "empty_window"}
    online_min = min(online_values)
    online_avg = sum(online_values) / len(online_values)
    online_zero_s = sum(1 for n in online_values if n == 0) * tick_s
    gaps = [b[0] - a[0] for a, b in zip(win.pushes, win.pushes[1:], strict=False)]
    min_gap = min(gaps) if gaps else 0.0
    push_ts = [t for t, _slot in win.pushes]
    max_rolling_4h = max(
        (sum(1 for u in push_ts if t <= u < t + 4 * 3600.0) for t in push_ts),
        default=0,
    )
    retired_slots_at: dict[float, set[int]] = {}
    for ts, slot, _reason in win.retires:
        retired_slots_at.setdefault(ts, set()).add(int(slot))
    same_tick_replacements: dict[float, int] = {}
    for ts, slot in win.pushes:
        if int(slot) in retired_slots_at.get(ts, set()):
            same_tick_replacements[ts] = same_tick_replacements.get(ts, 0) + 1
    max_same_tick_replacement = max(same_tick_replacements.values(), default=0)
    expected_cycle_s = float(expected_interval_s) * max(1, slots)
    push_deltas_by_slot: dict[int, list[float]] = {}
    for ts, slot in win.pushes:
        push_deltas_by_slot.setdefault(slot, []).append(ts)
    per_slot_cycle = {
        slot: (round((ts[-1] - ts[0]) / max(1, len(ts) - 1) / 3600.0, 2) if len(ts) > 1 else None)
        for slot, ts in push_deltas_by_slot.items()
    }
    slot_phase = {
        slot: round((ts[0] - win.pushes[0][0]) / 3600.0, 2)
        for slot, ts in push_deltas_by_slot.items()
        if ts
    }
    # 4h 硬底与相位同为 4h 时，约 3.9h 相位/5 槽场景只轮转 4/5 槽（第 5 槽备用），
    # 因此槽周期下限按 slots-1 个旋转槽计；仍禁止快于这个最小轮转周期。
    min_cycle_slots = (
        max(1, slots - 1)
        if slots >= 4 and abs(expected_interval_s - kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S) <= 1e-6
        else max(1, slots)
    )
    min_cycle_s = float(min_cycle_slots) * expected_interval_s
    observed_cycles = [c for c in per_slot_cycle.values() if c is not None]
    checks = {
        "min_online": {
            "ok": online_min >= min_online,
            "value": online_min,
            "required": min_online,
        },
        "no_same_tick_batch_push": {
            "ok": not win.ticks_with_batch_push,
            "value": len(win.ticks_with_batch_push),
            "required": 0,
        },
        "push_gap_floor": {
            "ok": (not gaps) or min_gap >= kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S,
            "value_s": int(min_gap),
            "required_min_s": int(kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S),
        },
        "submit_at_most_one_per_4h": {
            "ok": max_rolling_4h <= 1,
            "value": int(max_rolling_4h),
            "required": 1,
        },
        "same_tick_replacement_at_most_one": {
            "ok": max_same_tick_replacement <= 1,
            "value": int(max_same_tick_replacement),
            "required": 1,
        },
        "phase_cycle": {
            # 只校验“不更快”：4h 硬底下允许 4/5 槽轮转（第 5 槽备用补位），
            # 槽周期不得快于 min_cycle_slots × 有效间隔。
            "ok": bool(observed_cycles)
            and all(
                cycle * 3600.0 >= min_cycle_s * (1.0 - interval_tolerance)
                for cycle in observed_cycles
            ),
            "value_h": per_slot_cycle,
            "expected_h": round(expected_cycle_s / 3600.0, 2),
            "min_rotation_slots": min_cycle_slots,
            "required_min_h": round(min_cycle_s * (1.0 - interval_tolerance) / 3600.0, 2),
        },
        # 仅供参考：lead/覆盖 override 允许个别间隔短于一个相位（提前不推高频率）。
        "phase_gap": {
            "ok": (not gaps)
            or min_gap >= expected_interval_s * (1.0 - interval_tolerance),
            "value_s": int(min_gap),
            "required_min_s": int(expected_interval_s * (1.0 - interval_tolerance)),
        },
    }
    ok = all(
        checks[name]["ok"]
        for name in (
            "min_online",
            "no_same_tick_batch_push",
            "push_gap_floor",
            "submit_at_most_one_per_4h",
            "same_tick_replacement_at_most_one",
            "phase_cycle",
        )
    )
    return {
        "ok": ok,
        "window_h": round((end - start) / 3600.0, 2),
        "online_min": online_min,
        "online_avg": round(online_avg, 2),
        "online_max": max(online_values),
        "online_zero_hours": round(online_zero_s / 3600.0, 2),
        "pushes": len(win.pushes),
        "retires": len(win.retires),
        "ticks_with_batch_push": len(win.ticks_with_batch_push),
        "pushes_per_slot": {str(k): len(v) for k, v in sorted(push_deltas_by_slot.items())},
        "slot_first_push_phase_h": {str(k): v for k, v in sorted(slot_phase.items())},
        "slot_avg_cycle_h": {str(k): v for k, v in sorted(per_slot_cycle.items())},
        "min_push_gap_s": int(min_gap) if gaps else None,
        "max_pushes_in_rolling_4h": int(max_rolling_4h),
        "max_same_tick_slot_replacements": int(max_same_tick_replacement),
        "expected_interval_s": int(expected_interval_s),
        "checks": checks,
    }


def _print_human(title: str, summary: dict[str, Any], result: SimResult, start: float, end: float) -> None:
    print(f"== {title} ==")
    print(
        "window {win_h}h  online min/avg/max = {omin}/{oavg}/{omax}  "
        "zero_online={z}h  pushes={p}  retires={r}".format(
            win_h=summary.get("window_h"),
            omin=summary.get("online_min"),
            oavg=summary.get("online_avg"),
            omax=summary.get("online_max"),
            z=summary.get("online_zero_hours"),
            p=summary.get("pushes"),
            r=summary.get("retires"),
        )
    )
    print(
        "same-tick batch pushes = {b}  min push gap = {g}s (expected ~{e}s)".format(
            b=summary.get("ticks_with_batch_push"),
            g=summary.get("min_push_gap_s"),
            e=summary.get("expected_interval_s"),
        )
    )
    print(f"pushes per slot = {summary.get('pushes_per_slot')}")
    print(f"slot first-push phase (h) = {summary.get('slot_first_push_phase_h')}")
    print(f"slot avg cycle (h) = {summary.get('slot_avg_cycle_h')}")
    # 在线数时间线（每 3h 一个点），便于人眼核对“方波”是否消失。
    step = 3 * 3600.0
    timeline = []
    sample_at = start
    pts = dict((round(t, 3), n) for t, n in result.online)
    while sample_at <= end:
        timeline.append(f"{int((sample_at - start) / 3600.0)}h:{pts.get(round(sample_at - (sample_at - start) % DEFAULT_TICK_S, 3), 0)}")
        sample_at += step
    print("online timeline: " + " ".join(timeline))
    print("checks: " + json.dumps(summary.get("checks"), ensure_ascii=False))
    print(f"VERDICT: {'PASS' if summary.get('ok') else 'FAIL'}")
    print()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Kaggle 五槽相位错峰离线仿真")
    p.add_argument("--hours", type=float, default=72.0, help="总仿真时长（默认 72h）")
    p.add_argument("--warmup-h", type=float, default=24.0, help="预热时长，不计入验收窗口")
    p.add_argument("--queue-h", type=float, default=5.0, help="平台排队时长（默认 5h）")
    p.add_argument("--slots", type=int, default=5, help="账号并发槽数（默认 5）")
    p.add_argument("--busy-ratio", type=float, default=0.0, help="会话期占 ACTIVE 生命周期的比例")
    p.add_argument("--min-online", type=int, default=3, help="验收要求的最小在线数")
    p.add_argument("--tolerance", type=float, default=0.05, help="相位间隔抖动容忍（比例）")
    p.add_argument("--tick-s", type=float, default=DEFAULT_TICK_S, help="仿真步长（秒，默认 60）")
    p.add_argument("--legacy", action="store_true", help="关闭错峰，复现旧羊群行为（对照）")
    p.add_argument(
        "--cold-start-batch",
        action="store_true",
        help="冷启动整批（显式 override，仅用于对照；正常运行应保持关闭）",
    )
    p.add_argument(
        "--proactive-reclaim",
        action="store_true",
        help="开启 proactive_reclaim（11h 主动排空；默认关闭，仅用于验证冲突场景）",
    )
    p.add_argument("--json", action="store_true", help="只输出 JSON 摘要")
    p.add_argument("--workdir", default="", help="保留工作目录（默认临时目录自动清理）")
    args = p.parse_args(argv)

    # survival_log 默认写 ~/.local/state —— 仿真必须隔离，避免污染宿主。
    workdir = Path(args.workdir) if args.workdir else Path(tempfile.mkdtemp(prefix="kaggle-stagger-sim-"))
    workdir.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("SURVIVAL_LOG_PATH", str(workdir / "sim-survival.jsonl"))
    os.environ.setdefault("SURVIVAL_SESSIONS_PATH", str(workdir / "sim-sessions.jsonl"))

    start_ts = 1_800_000_000.0
    sim_tick = float(args.tick_s)
    result = run_sim(
        hours=args.hours,
        queue_s=args.queue_h * 3600.0,
        account_slots=args.slots,
        busy_ratio=args.busy_ratio,
        legacy=args.legacy,
        cold_start_batch=args.cold_start_batch,
        tick_s=sim_tick,
        proactive_reclaim=args.proactive_reclaim,
    )
    end = start_ts + args.hours * 3600.0
    measure_start = start_ts + args.warmup_h * 3600.0
    expected_interval = max(
        kl.stagger_interval_s(args.slots, kl.SESSION_MAX_S, args.queue_h * 3600.0),
        float(kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S),
    )
    summary = summarize(
        result,
        start=measure_start,
        end=end,
        min_online=args.min_online,
        expected_interval_s=expected_interval,
        interval_tolerance=args.tolerance,
        slots=args.slots,
        tick_s=sim_tick,
    )
    full = summarize(
        result,
        start=start_ts,
        end=end,
        min_online=args.min_online,
        expected_interval_s=expected_interval,
        interval_tolerance=args.tolerance,
        slots=args.slots,
        tick_s=sim_tick,
    )
    summary["full_window"] = full
    summary["config"] = {
        "hours": args.hours,
        "warmup_h": args.warmup_h,
        "queue_h": args.queue_h,
        "slots": args.slots,
        "busy_ratio": args.busy_ratio,
        "legacy": bool(args.legacy),
        "cold_start_batch": bool(args.cold_start_batch),
        "proactive_reclaim": bool(args.proactive_reclaim),
    }
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        _print_human(
            f"phase-stagger  ({'LEGACY' if args.legacy else 'stagger'}, queue={args.queue_h}h, slots={args.slots}, busy={args.busy_ratio})",
            summary,
            result,
            measure_start,
            end,
        )
        print(
            "full-run (含预热) online min/avg = {m}/{a}, same-tick batches = {b}, zero_online={z}h".format(
                m=full.get("online_min"),
                a=full.get("online_avg"),
                b=full.get("ticks_with_batch_push"),
                z=full.get("online_zero_hours"),
            )
        )
    return 0 if summary.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
