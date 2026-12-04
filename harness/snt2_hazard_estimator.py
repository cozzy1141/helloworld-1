#!/usr/bin/env python3
"""SNT-2 区间删失竞争风险危害估计器（stdlib-only）。

规格（设计文档 §4）::

    死亡租约贡献似然 L = S(L_i) - S(R_i)（按死因 cause-specific 拆分），
    删失租约贡献 S(C_i)；分段指数基线（分钟）:
    0-2 / 2-5 / 5-10 / 10-15 / 15-30 / 30-60 / 60-120 / 120-240 / 240-720。
    竞争风险: platform_cap 与 recycled 等死因分开估 cause-specific hazard;
    账号 gamma frailty（empirical Bayes 向 provider 均值收缩）;
    时变协变量 busy / starts24 / load 以 Cox 乘性调整叠加分段基线。

只产出版本化参数表（与 harness/lease_params.py 的 SEED 同构），不改生产派发参数。
"""
from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Sequence

SEGMENT_EDGES_MIN = (2.0, 5.0, 10.0, 15.0, 30.0, 60.0, 120.0, 240.0, 720.0)
SEGMENT_LABELS = ("0-2", "2-5", "5-10", "10-15", "15-30", "30-60", "60-120", "120-240", "240-720")
N_SEGMENTS = len(SEGMENT_EDGES_MIN)
SEGMENT_LENGTHS_MIN = tuple(
    (SEGMENT_EDGES_MIN[0],) + tuple(SEGMENT_EDGES_MIN[i] - SEGMENT_EDGES_MIN[i - 1] for i in range(1, N_SEGMENTS))
)
CAUSES = ("platform_cap", "recycled_1006", "quota_reject", "executor_crash", "manual", "unknown")
#: 参与拟合的协变量（标准化后进入 eta）。
COVARIATES = ("busy", "starts24", "load")
ZERO_DEATH_UPPER_BOUND = 3.0  # 零死亡层 95% 上界 ≈ 3 / 暴露分钟（rule of three）
PARAM_FORMAT = "h1-params-v2"


@dataclass(frozen=True)
class LeaseRecord:
    """归一化 SNT-1 租约记录；时间戳 Unix 秒。"""
    lease_id: str
    provider: str
    account: str
    t_allocate: float
    t_register: float | None
    last_alive_probe: float | None
    first_dead_probe: float | None
    death_cause: str
    state_timeline: tuple[dict[str, Any], ...] = ()
    starts_24h_at_alloc: float = 0.0
    quota_tier: str = ""
    successor: dict[str, Any] | None = None
    sessions: tuple[dict[str, Any], ...] = ()
    busy: float = 0.0
    load: float = 0.0


def parse_record(row: dict[str, Any]) -> LeaseRecord:
    """解析一条 SNT-1 JSON 对象。"""
    return LeaseRecord(
        lease_id=str(row.get("lease_id", "")),
        provider=str(row.get("provider", "")),
        account=str(row.get("account", "")),
        t_allocate=float(row["t_allocate"]),
        t_register=None if row.get("t_register") is None else float(row["t_register"]),
        last_alive_probe=None if row.get("last_alive_probe") is None else float(row["last_alive_probe"]),
        first_dead_probe=None if row.get("first_dead_probe") is None else float(row["first_dead_probe"]),
        death_cause=str(row.get("death_cause", "") or ""),
        state_timeline=tuple(row.get("state_timeline") or ()),
        starts_24h_at_alloc=float(row.get("starts_24h_at_alloc", 0.0) or 0.0),
        quota_tier=str(row.get("quota_tier", "")),
        successor=row.get("successor"),
        sessions=tuple(row.get("sessions") or ()),
        busy=float(row.get("busy", 1.0 if row.get("sessions") else 0.0) or 0.0),
        load=float(row.get("load", 0.0) or 0.0),
    )


def load_jsonl(path: str | Path) -> list[LeaseRecord]:
    out: list[LeaseRecord] = []
    with Path(path).open(encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                out.append(parse_record(json.loads(line)))
    return out


@dataclass(frozen=True)
class Obs:
    """一条租约的删失观测（分钟制）。event=True 为死于 cause 的区间删失 (L,R]；否则在 C 处删失。"""
    provider: str
    account: str
    event: bool
    cause: str
    L: float
    R: float
    x: tuple[float, float, float]  # busy, starts24, load


def _segment_bounds(i: int) -> tuple[float, float]:
    lo = 0.0 if i == 0 else SEGMENT_EDGES_MIN[i - 1]
    return lo, SEGMENT_EDGES_MIN[i]


def _cum_span(seg: int, t: float) -> float:
    """[0, t] 与第 seg 段的重叠长度（最后一段无上界）。"""
    if t <= 0.0:
        return 0.0
    lo, hi = _segment_bounds(seg)
    if t <= lo:
        return 0.0
    if seg == N_SEGMENTS - 1 or t < hi:
        return t - lo
    return hi - lo


def _spans(t: float) -> tuple[float, ...]:
    return tuple(_cum_span_diff(s, t) for s in range(N_SEGMENTS))


def _cum_span_diff(seg: int, t: float) -> float:
    return _cum_span(seg, t) - (_cum_span(seg, SEGMENT_EDGES_MIN[seg - 1]) if seg > 0 and t > SEGMENT_EDGES_MIN[seg - 1] else (0.0 if seg == 0 else _cum_span(seg, min(t, SEGMENT_EDGES_MIN[seg - 1]))))


def to_observations(records: Iterable[LeaseRecord]) -> list[Obs]:
    """SNT-1 记录 → 区间删失观测；时间窗 [t_allocate, probe]，分钟制。"""
    out: list[Obs] = []
    for r in records:
        base = r.t_allocate
        if r.first_dead_probe is not None and r.death_cause:
            L = max(0.0, (r.last_alive_probe or r.first_dead_probe) - base) / 60.0
            R = max(L + 1e-9, (r.first_dead_probe - base) / 60.0)
            out.append(Obs(r.provider, r.account, True, r.death_cause, L, R, (r.busy, r.starts_24h_at_alloc, r.load)))
        elif r.last_alive_probe is not None:
            C = max(0.0, (r.last_alive_probe - base) / 60.0)
            out.append(Obs(r.provider, r.account, False, "", C, C, (r.busy, r.starts_24h_at_alloc, r.load)))
    return out


def _scaler(obs: Sequence[Obs]) -> tuple[tuple[float, ...], tuple[float, ...]]:
    n = max(len(obs), 1)
    means = tuple(sum(o.x[j] for o in obs) / n for j in range(3))
    scales = []
    for j in range(3):
        var = sum((o.x[j] - means[j]) ** 2 for o in obs) / n
        scales.append(math.sqrt(var) if var > 1e-12 else 1.0)
    return means, tuple(scales)
