#!/usr/bin/env python3
"""Colab 并行池策略层：proxy 负载均衡 + 按负载自动开关租约。

本模块是**纯策略/状态机**，不直接起租约、不写控制文件、不读网络：

* ``balance`` 把租约负载快照换算成 proxy control v2 的 ``targets``/``weights``；
  负载不可用的后端权重 0（proxy 摘出 active），可用性恢复后自动回正；
* ``LeaseGate`` 按迟滞阈值决定何时开一条 pool 租约、何时关一条，所有时间来自
  注入的 ``now``，不读墙钟、不 sleep、不重试；
* ``ParallelPool`` 把两者合成一条 ``tick(now, load) -> PoolDecision``，调用方
  负责执行 ``actions`` 与把 ``control`` 写进 colab-proxy。

默认关闭（``ParallelPoolConfig.enabled=False``）：``tick`` 返回空动作，
``control`` 保持 ``apply_default()`` 的单目标 v1 兼容形态。开关必须在配置里
显式打开，且路由 decisions 由调用方接管；本模块本身只算不变式，不产生副作用。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping

# 与 rotation_controller.py 的 POOL_WEIGHT_MIN/MAX 对齐；权重钳到该区间，
# 0 只留给“负载不可用/显式禁用”的后端，proxy 会把 weight<=0 摘出 active。
WEIGHT_MIN = 0.1
WEIGHT_MAX = 10.0
DEFAULT_WEIGHT = 1.0
DEFAULT_CONTROL_GENERATION = 1


def _finite_number(value: Any) -> float | None:
    """int/float（排除 bool）且有限才返回 float，否则 None。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    result = float(value)
    return result if math.isfinite(result) else None


def load_per_cpu(entry: Any) -> float | None:
    """负载口径 ``load1 / cpu``；显式 ``load_per_cpu`` 优先。

    ``load1``/``cpu`` 任一非法（缺字段、负数、NaN/inf、cpu<=0）都按“未知”
    处理，绝不拿连接数猜负载。
    """
    if not isinstance(entry, Mapping):
        return None
    explicit = _finite_number(entry.get("load_per_cpu"))
    if explicit is not None and explicit >= 0:
        return explicit
    load = _finite_number(entry.get("load1"))
    cpu = _finite_number(entry.get("cpu"))
    if load is None or cpu is None or load < 0 or cpu <= 0:
        return None
    return load / cpu


def usable(entry: Any) -> bool:
    """健康/可达判定：显式不可用标记优先，其余按 load 是否可读。"""
    if not isinstance(entry, Mapping):
        return False
    for key in ("unreachable", "down", "overloaded", "at_capacity"):
        if entry.get(key) is True:
            return False
    if entry.get("source") == "proxy" and entry.get("unreachable") is not False:
        # 与 rotation_controller._dynamic_weight 对齐：health 探活失败的快照
        # source=proxy，权重 0；显式 unreachable=False 可覆盖。
        return False
    return load_per_cpu(entry) is not None


def balance_weight(entry: Any) -> tuple[float, dict[str, Any]]:
    """``free_sessions / (1 + load_per_cpu)``，钳到 [0.1, 10]。

    返回 ``(weight, inputs)``；不可用/负载未知回落到 ``DEFAULT_WEIGHT``，
    inputs 记录原因，避免代理权重把“未知”误读成“很闲”。
    """
    if not usable(entry):
        return 0.0, {"weight": 0.0, "reason": "unavailable"}
    ratio = load_per_cpu(entry)
    assert isinstance(entry, Mapping)
    free = _finite_number(entry.get("free_sessions"))
    if free is None:
        sessions = _finite_number(entry.get("sessions"))
        max_sessions = _finite_number(entry.get("max_sessions"))
        if sessions is not None and max_sessions is not None and max_sessions > 0:
            free = max(0.0, max_sessions - sessions)
    inputs: dict[str, Any] = {"load_per_cpu": ratio, "free_sessions": free}
    if ratio is None or free is None:
        inputs["weight"] = DEFAULT_WEIGHT
        inputs["reason"] = "partial_load"
        return DEFAULT_WEIGHT, inputs
    weight = max(WEIGHT_MIN, min(WEIGHT_MAX, free / (1.0 + ratio)))
    inputs["weight"] = weight
    return weight, inputs


def build_balance_control(
    entries: Mapping[str, Any],
    *,
    generation: int,
    target: str = "",
    now: float = 0.0,
    always_include: Iterable[str] = (),
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """从负载快照生成 proxy control v2 与权重输入明细。

    ``always_include`` 里的名字即使没有负载快照也保留在 targets 中（权重
    回落 1.0），用于轮转 target/活跃租约不能被负载探测失败摘掉的场景。
    若最终没有任何正权重目标，返回全 0 权重让调用方**拒绝写入**，由调用方
    保持上一版 control；本函数不自行 fallback 到不存在的上游。
    """
    names: list[str] = []
    for name in list(always_include) + list(entries):
        if isinstance(name, str) and name and name not in names:
            names.append(name)
    if target and target not in names:
        names.insert(0, target)
    weights: dict[str, float] = {}
    detail: dict[str, dict[str, Any]] = {}
    for name in names:
        weight, inputs = balance_weight(entries.get(name))
        weights[name] = weight
        detail[name] = inputs
    control: dict[str, Any] = {
        "version": 2,
        "mode": "balance",
        "target": target,
        "targets": names,
        "weights": weights,
        "generation": int(generation),
        "updated": float(now),
    }
    return control, detail


@dataclass(frozen=True)
class ParallelPoolConfig:
    """全部阈值均为显式配置；默认关闭，开池也不会删掉轮转 active。"""

    enabled: bool = False
    min_serving: int = 1
    max_extra: int = 0
    scale_out_load_per_cpu: float = 3.5
    scale_out_ticks: int = 3
    scale_in_load_per_cpu: float = 1.5
    scale_in_seconds: float = 600.0
    # 负载未知是否算低负载：默认 False（未知不缩容，避免误关租约）。
    unknown_is_idle: bool = False

    def __post_init__(self) -> None:
        if self.min_serving < 0:
            raise ValueError("min_serving 不能为负")
        if self.max_extra < 0:
            raise ValueError("max_extra 不能为负")
        if self.scale_out_load_per_cpu <= 0 or self.scale_out_ticks < 1:
            raise ValueError("scale_out 阈值/ticks 必须为正")
        if self.scale_in_load_per_cpu <= 0 or self.scale_in_seconds <= 0:
            raise ValueError("scale_in 阈值/时长必须为正")
        if self.scale_in_load_per_cpu >= self.scale_out_load_per_cpu:
            raise ValueError("scale_in 阈值必须小于 scale_out 阈值（迟滞）")


@dataclass
class LeaseGate:
    """按负载迟滞 + stay 时间决定 pool 租约开关；时钟完全由调用方注入。"""

    config: ParallelPoolConfig
    hot_ticks: dict[str, int] = field(default_factory=dict)
    low_since: dict[str, float] = field(default_factory=dict)

    def observe(self, backend: str, entry: Any, now: float) -> float | None:
        """更新连续计数并返回本后端的 ``load_per_cpu``（不可用返回 None）。"""
        cfg = self.config
        ratio = load_per_cpu(entry)
        if ratio is not None and ratio > cfg.scale_out_load_per_cpu:
            self.hot_ticks[backend] = self.hot_ticks.get(backend, 0) + 1
        else:
            self.hot_ticks[backend] = 0
        low = ratio is not None and ratio < cfg.scale_in_load_per_cpu
        if low:
            self.low_since.setdefault(backend, float(now))
        elif ratio is None and cfg.unknown_is_idle:
            # 仅在运维显式声明“未知算空闲”时才给未知负载记时。
            self.low_since.setdefault(backend, float(now))
        else:
            self.low_since.pop(backend, None)
        return ratio

    def should_open(self, backend: str) -> bool:
        return self.hot_ticks.get(backend, 0) >= self.config.scale_out_ticks

    def should_close(self, backend: str, now: float) -> bool:
        since = self.low_since.get(backend)
        if since is None:
            return False
        return float(now) - since >= self.config.scale_in_seconds

    def clear(self, backend: str) -> None:
        self.hot_ticks.pop(backend, None)
        self.low_since.pop(backend, None)


@dataclass
class PoolDecision:
    """一次 tick 的输出：动作列表 + 目标权重 + 本轮 gate 状态。"""

    actions: list[dict[str, Any]] = field(default_factory=list)
    control: dict[str, Any] | None = None
    weight_inputs: dict[str, dict[str, Any]] = field(default_factory=dict)
    load: dict[str, float | None] = field(default_factory=dict)
    serving: int = 0
    generation: int = DEFAULT_CONTROL_GENERATION

    def as_dict(self) -> dict[str, Any]:
        return {
            "enabled": bool(self.actions or self.control),
            "actions": self.actions,
            "control": self.control,
            "weight_inputs": self.weight_inputs,
            "load": self.load,
            "serving": self.serving,
            "generation": self.generation,
        }


class ParallelPool:
    """``balance`` + ``LeaseGate`` 的合成入口；全部状态显式可注入。"""

    def __init__(
        self,
        config: ParallelPoolConfig | None = None,
        *,
        target: str = "",
        generation: int = DEFAULT_CONTROL_GENERATION,
    ) -> None:
        self.config = config or ParallelPoolConfig()
        self.target = target
        self.generation = int(generation)
        self.gate = LeaseGate(self.config)
        self.pool: dict[str, dict[str, Any]] = {}
        self.serving: int = 0

    def apply_default(self, now: float = 0.0) -> dict[str, Any]:
        """flag 关闭时的 v1 单目标 control；没有任何动作/副作用。"""
        return {
            "version": 1,
            "target": self.target,
            "generation": self.generation,
            "updated": float(now),
        }

    def tick(
        self,
        now: float,
        load: Mapping[str, Any],
        *,
        entries: Mapping[str, Any] | None = None,
    ) -> PoolDecision:
        """推进一个控制 tick。

        ``load`` 是所有候选/在池后端的健康快照；``entries`` 可额外给出不参与
        决策（不进 gate）但仍要参与代理权重的后端。返回 ``PoolDecision``：
        ``actions`` 是 ``open``/``close`` 租约意图，调用方自行落地；``control``
        是本轮应写入 proxy 的 v2 文件（内容/权重不变时 generation 不递增）。
        """
        decision = PoolDecision(generation=self.generation)
        if not self.config.enabled:
            decision.control = self.apply_default(now)
            return decision

        snapshot = dict(entries or {})
        snapshot.update(load)
        for backend, entry in load.items():
            decision.load[backend] = self.gate.observe(backend, entry, now)

        # 1) 关：先摘目标，再给调用方 drain/stop 的意图（active 永不在 pool 里）。
        for backend in sorted(list(self.pool)):
            if not self.gate.should_close(backend, now):
                continue
            self.pool.pop(backend, None)
            self.gate.clear(backend)
            decision.actions.append(
                {
                    "action": "close",
                    "backend": backend,
                    "reason": "low_load_dwell",
                    "at": float(now),
                }
            )

        # 2) 开：连续 hot ticks 达阈值才开；每 tick 最多一条，受 max_extra 限制。
        if len(self.pool) < self.config.max_extra:
            for backend in sorted(load):
                if backend in self.pool or not self.gate.should_open(backend):
                    continue
                if not usable(load[backend]):
                    continue
                self.pool[backend] = {"opened_at": float(now)}
                self.gate.clear(backend)
                decision.actions.append(
                    {
                        "action": "open",
                        "backend": backend,
                        "reason": "sustained_load",
                        "at": float(now),
                    }
                )
                break

        # 3) proxy 目标 = 轮转 target + 所有在池后端；权重按当前健康快照动态算。
        # 已关闭的后端不再参与权重：否则 load 快照里的残留会把它带回 targets。
        active_weights = {
            name: entry
            for name, entry in snapshot.items()
            if name in self.pool or name == self.target
        }
        always = [self.target] if self.target else []
        always += [name for name in sorted(self.pool) if name not in always]
        control, detail = build_balance_control(
            active_weights,
            generation=self.generation,
            target=self.target,
            now=now,
            always_include=always,
        )
        if not any(weight > 0 for weight in control["weights"].values()):
            # 全 0：保持上一版 control（调用方不得写入），generation 不动。
            decision.control = None
            decision.weight_inputs = detail
            decision.serving = self.serving
            return decision
        if (
            control["targets"] == self._last_targets
            and control["weights"] == self._last_weights
            and control["mode"] == self._last_mode
        ):
            # 内容不变不 bump generation：避免每分钟刷 control 让 proxy 抖动。
            control["generation"] = self.generation
        else:
            self.generation += 1
            control["generation"] = self.generation
            self._last_targets = list(control["targets"])
            self._last_weights = dict(control["weights"])
            self._last_mode = control["mode"]
        decision.control = control
        decision.weight_inputs = detail
        decision.serving = self.serving
        return decision

    _last_targets: list[str] = field(default_factory=list)
    _last_weights: dict[str, float] = field(default_factory=dict)
    _last_mode: str = ""

    def status(self) -> dict[str, Any]:
        """可观测快照：不含任何 token/凭据。"""
        return {
            "enabled": bool(self.config.enabled),
            "target": self.target,
            "generation": self.generation,
            "pool": {name: dict(row) for name, row in self.pool.items()},
            "hot_ticks": dict(self.gate.hot_ticks),
            "low_since": dict(self.gate.low_since),
        }
