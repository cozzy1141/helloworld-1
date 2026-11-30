#!/usr/bin/env python3
"""租约热轮转的纯决策层。

设计约束
--------
* 决策不碰网络/线程/磁盘：输入是 ``now`` + 账号/租约快照，输出是一组 Action。
  真正的副作用（LeaseManager.create/stop、bridge draining、affinity 改写）
  由 RotationController 执行；本模块因此可以完全离线单测。
* 硬不变量：**后继 lease 到 READY（active）之前，绝不停旧的 active lease。**
* 兜底：临期且既没有 warm、又没有可用账号时，发出一次 FallbackRescue，
  让控制器在旧租约自然断掉前把工作区拉回来（best-effort、每租约仅一次）。
* 账号选择复用 scheduler 的语义：停用 / 冷却 / 最小间隔 / 失败退避，再叠加
  24h / 7d 的滚动预算。Google 不公布真实配额，所以预算只是软约束，靠
  412/429 反馈修正。

术语
----
* active：当前接流量的 lease（``role="active"``）。
* warm：提前拉起、等待接棒的后继 lease（``role="warm"``）。
* pool：在轮转之外额外分担流量的池成员（``role="pool"``）。``plan()`` 只在
  本轮没有任何轮转动作时才计算 pool 的扩容/缩容；轮转优先，pool 让路。
* draining：active 已确定要下线，新流量不应再进入；等会话数归零或硬上限到后 stop。
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

# 租约状态（与 executor_lease.py 保持一致）
STARTING = "starting"
ACTIVE = "active"
STOPPING = "stopping"
STOPPED = "stopped"
FAILED = "failed"
LOST = "lost"

HOLDING_STATUSES = {STARTING, ACTIVE, STOPPING}
TERMINAL_STATUSES = {STOPPED, FAILED, LOST}

# 租约角色
ROLE_ACTIVE = "active"
ROLE_WARM = "warm"
ROLE_POOL = "pool"

#: “任一后端因 load 被拒新会话”的连续 tick 数（固定 2，不做成配置）。
POOL_REJECT_TICKS = 2
#: “任一后端因内存被拒 admit”的连续 tick 数（与 load 拒接脱节的第三条触发，
#: 固定 2，不做成配置）。信号由控制器累计成 mem_reject_ticks。
POOL_MEM_REJECT_TICKS = 2

#: pool 租约 TTL（秒）；expires_at - TTL 即建租约时间。
POOL_LEASE_TTL_S = 11 * 3600
#: 新建池成员的最短寿命：躲过 scale_in_minutes(10min) 的“出生即低负载”窗口。
POOL_MIN_AGE_S = 30 * 60


# ── 账号用量与预算 ──────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Budget:
    """账号的软预算。数值是经验值，不是 Google 的真实配额。"""

    max_hours_24h: float = 4.0
    max_hours_7d: float = 20.0
    max_starts_24h: int = 3


@dataclass(frozen=True)
class Usage:
    hours_24h: float = 0.0
    hours_7d: float = 0.0
    starts_24h: int = 0


@dataclass(frozen=True)
class AccountView:
    slug: str
    backend: str  # 例如 colab-a / colab-b，必须与 relay -backend 一致
    enabled: bool = True
    cooldown_until: float = 0.0
    consecutive_failures: int = 0
    last_used: float | None = None
    usage: Usage = field(default_factory=Usage)
    budget: Budget = field(default_factory=Budget)


@dataclass(frozen=True)
class LeaseView:
    id: str
    account: str
    name: str  # backend 名（serve -name / relay -backend）
    status: str
    role: str = ""  # active / warm / ""（旧记录）
    created: float = 0.0
    started: float | None = None
    expires_at: float | None = None
    draining: bool = False
    draining_since: float | None = None
    finished: float | None = None
    unassigned: bool = False


@dataclass(frozen=True)
class PoolConfig:
    """轮转之外的额外算力池（``role="pool"``）的扩容/缩容参数。

    负载口径是 ``load1 / cpu``（每核 load）。缩容永远只挑 pool 成员，active
    不在候选里；扩容在轮转动作存在的 tick 让路。
    """

    #: 默认关闭：pool 会额外占 runtime，必须由运维显式打开。
    #: 池成员数没有固定上限，只受空闲账号数约束。
    enabled: bool = False
    scale_out_load_per_cpu: float = 3.5
    scale_out_ticks: int = 3
    scale_in_load_per_cpu: float = 1.5
    scale_in_minutes: float = 10.0
    drain_timeout_s: float = 600.0


@dataclass(frozen=True)
class RotationConfig:
    #: 默认关闭：轮转会在两个账号上同时占 runtime，必须由运维显式打开。
    enabled: bool = False
    lead_s: float = 900.0  # 提前多久拉起后继（bootstrap + probe + 排空）
    window_s: float = 6 * 3600.0  # 一次租约计划服务时长
    drain_timeout_s: float = 300.0  # draining 预期排空时长；超期只告警，不触发 Stop（P0-2）
    drain_max_s: float = 3600.0  # 自 draining 起的绝对最长等待；到点即 Stop（即使还有会话）
    drain_min_remaining_s: float = 600.0  # 旧租约剩余寿命低于此值即 Stop（即使还有会话）
    unassign_after_s: float = 900.0  # stop 后多久释放 runtime（0 = 不自动释放）
    min_interval_s: float = 30.0  # 同账号两次分配的礼貌间隔
    min_window_s: float = 1800.0  # 预算不足 30 分钟就不用这个号
    pool: PoolConfig = field(default_factory=PoolConfig)


# ── Action：决策层唯一输出 ──────────────────────────────────────────────────


@dataclass(frozen=True)
class CreateLease:
    account: str
    backend: str
    ttl_s: float
    role: str = ROLE_WARM


@dataclass(frozen=True)
class MarkDraining:
    lease_id: str
    backend: str


@dataclass(frozen=True)
class ClearDraining:
    backend: str


@dataclass(frozen=True)
class Promote:
    lease_id: str
    backend: str


@dataclass(frozen=True)
class StopLease:
    lease_id: str
    force_unassign: bool = False


@dataclass(frozen=True)
class UnassignLease:
    lease_id: str


@dataclass(frozen=True)
class FallbackRescue:
    """临期且后继无望时的 last-resort 抢救；只拉工作区，不动租约。"""

    lease_id: str
    backend: str


@dataclass(frozen=True)
class Alert:
    kind: str
    message: str


@dataclass
class Plan:
    now: float
    active: LeaseView | None = None
    warm: LeaseView | None = None
    pool: list[LeaseView] = field(default_factory=list)
    actions: list[Any] = field(default_factory=list)
    candidates: list[dict[str, Any]] = field(default_factory=list)
    reason: str = ""


# ── 账号选择 ────────────────────────────────────────────────────────────────


def _still_holding(lease: LeaseView) -> bool:
    return lease.status in HOLDING_STATUSES


def _warm_stuck(warm: LeaseView, now: float, cfg: RotationConfig) -> bool:
    """warm 超过预期 bootstrap 时间还没 READY；调用方应发告警而不是静默等。"""
    started = warm.started or warm.created or now
    return now - started >= max(cfg.lead_s, 60.0)


def _pick_active(leases: Iterable[LeaseView]) -> LeaseView | None:
    rows = list(leases)
    explicit = [lease for lease in rows if lease.role == ROLE_ACTIVE]
    if explicit:
        # 只有 holding 的才算“当前在服务”；failed/lost 要返回给上层做故障转移；
        # 全是 stopped 时返回 None，让 plan 走“重新起一个 active”的路径。
        holding = [lease for lease in explicit if _still_holding(lease)]
        if holding:
            return max(holding, key=lambda lease: lease.created)
        failed = [lease for lease in explicit if lease.status in (FAILED, LOST)]
        if failed:
            return max(failed, key=lambda lease: lease.created)
        return None
    # 兼容旧记录：没有 role 时，把 active/starting 视为当前。
    legacy = [lease for lease in rows if lease.role == "" and lease.status in (ACTIVE, STARTING)]
    if legacy:
        return max(legacy, key=lambda lease: lease.created)
    return None


def _pick_warm(leases: Iterable[LeaseView]) -> LeaseView | None:
    # STOPPING 的 warm 已经在收尾，不能拿来当“后继已就绪/正在拉起”的证据。
    rows = [
        lease for lease in leases if lease.role == ROLE_WARM and lease.status in (STARTING, ACTIVE)
    ]
    return max(rows, key=lambda lease: lease.created) if rows else None


def _pick_pool(leases: Iterable[LeaseView]) -> list[LeaseView]:
    """holding 的 pool 租约（按 created 升序）。

    pool 是多实例，和 ``_pick_active`` / ``_pick_warm`` 不同，这里返回列表。
    终态（stopped/failed/lost）的 pool 租约不算在册，不占池容量。
    """
    rows = [lease for lease in leases if lease.role == ROLE_POOL and _still_holding(lease)]
    return sorted(rows, key=lambda lease: lease.created)


def _pick_pool_takeover(leases: Iterable[LeaseView], now: float) -> LeaseView | None:
    """挑一个能接管 active 的健康池租约：role=pool、status=active（已就绪，
    不含还在 bootstrap 的 starting）、未 draining、未过期，剩余时间最长
    的优先。没有时返回 None（调用方再走 bootstrap）。

    这是 active 死亡且无 warm 就绪时的兜底：池租约已经跑着一个健康
    runtime，直接把它提升为 active，比从零 bootstrap 新租约更快，也
    不需要空闲账号（bootstrap 在账号全被池占满时会拿不到账号）。
    """
    best: LeaseView | None = None
    for lease in leases:
        if lease.role != ROLE_POOL:
            continue
        if lease.status != ACTIVE or lease.draining:
            continue
        if lease.expires_at is not None and lease.expires_at <= now:
            continue
        if best is None:
            best = lease
            continue
        best_rem = best.expires_at if best.expires_at is not None else float("inf")
        rem = lease.expires_at if lease.expires_at is not None else float("inf")
        if rem > best_rem:
            best = lease
    return best


def load_per_cpu(entry: Any) -> float | None:
    """从 ``backend_load[backend]`` 取每核 load。

    优先用调用方预计算好的 ``load_per_cpu``；否则用 ``load1 / cpu``。
    缺失、非数值、``cpu <= 0`` 一律返回 None（未知），调用方必须保守处理。
    """
    if not isinstance(entry, dict):
        return None
    raw = entry.get("load_per_cpu")
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw):
        return float(raw)
    load = entry.get("load1")
    cpu = entry.get("cpu")
    if isinstance(load, bool) or isinstance(cpu, bool):
        return None
    if not isinstance(load, (int, float)) or not isinstance(cpu, (int, float)):
        return None
    if not math.isfinite(load) or not math.isfinite(cpu) or cpu <= 0:
        return None
    return float(load) / float(cpu)


def _entry_number(entry: Any, key: str) -> float | None:
    if not isinstance(entry, dict):
        return None
    raw = entry.get(key)
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
        return None
    return float(raw)


def _pool_hot(entry: Any, cfg: RotationConfig) -> bool:
    """该后端连续 ``scale_out_ticks`` 个 tick 每核 load 都超扩容阈值。"""
    ratio = load_per_cpu(entry)
    ticks = _entry_number(entry, "hot_ticks")
    return (
        ratio is not None
        and ratio > cfg.pool.scale_out_load_per_cpu
        and ticks is not None
        and ticks >= cfg.pool.scale_out_ticks
    )


def _pool_rejected(entry: Any) -> bool:
    """该后端连续 ``POOL_REJECT_TICKS`` 个 tick 因 load 拒掉新会话。"""
    ticks = _entry_number(entry, "reject_ticks")
    return ticks is not None and ticks >= POOL_REJECT_TICKS


def _pool_memory_rejected(entry: Any) -> bool:
    """该后端连续 ``POOL_MEM_REJECT_TICKS`` 个 tick 因内存被拒 admit。

    与 load 口径完全独立：即使 load1/cpu 很低、reject_ticks 为 0，只要
    内存门连续拒绝也照常扩容（P0：内存门与扩容触发脱节）。
    """
    ticks = _entry_number(entry, "mem_reject_ticks")
    return ticks is not None and ticks >= POOL_MEM_REJECT_TICKS


def _pool_low_enough(entry: Any, cfg: RotationConfig, now: float) -> bool:
    """缩容的单后端条件：低负载、持续够久、会话少、且没有活连接。

    连接数读不到也按“不知道有没有连接”保守不缩（不猜 0）。
    """
    connections = _entry_number(entry, "connections")
    if connections is None or connections != 0:
        return False
    ratio = load_per_cpu(entry)
    if ratio is None or ratio >= cfg.pool.scale_in_load_per_cpu:
        return False
    low_since = _entry_number(entry, "low_since")
    if low_since is None or now - low_since < cfg.pool.scale_in_minutes * 60.0:
        return False
    sessions = _entry_number(entry, "sessions")
    max_sessions = _entry_number(entry, "max_sessions")
    if sessions is None or max_sessions is None or max_sessions <= 0:
        return False
    return sessions < max_sessions / 2.0


def _pool_serving_backends(active: LeaseView | None, pool: list[LeaseView]) -> list[str]:
    """负载判断要看“当前在接流量的后端”。

    有 pool 成员时只看非 draining 的成员（缩容中的成员正在退出，不参与
    “全部 hot / 全部 low” 的判断）；pool 为空时退回当前 active——否则池
    永远无法从 0 扩起来。
    """
    members = [lease.name for lease in pool if lease.status == ACTIVE and not lease.draining]
    if members:
        return members
    if not pool and active is not None and active.name:
        return [active.name]
    return []


def _in_rotation_lead_window(
    active: LeaseView | None, warm: LeaseView | None, now: float, cfg: RotationConfig
) -> bool:
    """是否处于轮转的 lead/交接窗口；此时不启动新的 pool 扩缩容动作。"""
    if active is None or active.status == STARTING:
        return True
    if warm is not None:
        return True
    if active.expires_at is not None and active.expires_at - now <= cfg.lead_s:
        return True
    return False


def _granted_window(acc: AccountView, cfg: RotationConfig) -> tuple[float, float] | None:
    """返回 (lease TTL, 实际可服务时长)；预算不足返回 None。

    TTL 包含 lead：runtime 从 allocate 就开始算时间，提前拉起的 lead 会吃掉
    租约窗口，所以 TTL = 可服务时长 + lead。
    """
    if acc.usage.starts_24h >= acc.budget.max_starts_24h:
        return None
    remain_24h = (acc.budget.max_hours_24h - acc.usage.hours_24h) * 3600.0
    remain_7d = (acc.budget.max_hours_7d - acc.usage.hours_7d) * 3600.0
    avail = min(cfg.window_s, remain_24h, remain_7d)
    granted = avail - cfg.lead_s
    if granted < cfg.min_window_s:
        return None
    return granted + cfg.lead_s, granted


def _eligibility(
    acc: AccountView, now: float, cfg: RotationConfig, holding: set[str], exclude: set[str]
) -> tuple[bool, str]:
    if not acc.enabled:
        return False, "已停用"
    if acc.slug in exclude:
        return False, "当前 active，跳过"
    if acc.slug in holding:
        return False, "占用中：该号还有一个 runtime"
    if acc.cooldown_until > now:
        return False, f"冷却中：还剩 {int(acc.cooldown_until - now)} 秒"
    if acc.last_used is not None and now - acc.last_used < cfg.min_interval_s:
        return False, f"刚用过：距上次 {int(now - acc.last_used)} 秒"
    if acc.usage.starts_24h >= acc.budget.max_starts_24h:
        return False, "24h 启动次数已达上限"
    return True, "可用"


def pick_account(
    now: float,
    cfg: RotationConfig,
    accounts: Iterable[AccountView],
    leases: Iterable[LeaseView],
    *,
    exclude: Iterable[str] = (),
) -> tuple[AccountView | None, list[dict[str, Any]]]:
    """按调度器同款语义挑号；返回 (账号, 候选评估表)。"""
    holding = {lease.account for lease in leases if _still_holding(lease)}
    exclude_set = set(exclude)
    rows: list[dict[str, Any]] = []
    usable: list[AccountView] = []
    for acc in accounts:
        ok, reason = _eligibility(acc, now, cfg, holding, exclude_set)
        grant = _granted_window(acc, cfg)
        if ok and grant is None:
            ok, reason = False, "预算不足（24h/7d 可服务时长不够）"
        rows.append(
            {
                "slug": acc.slug,
                "backend": acc.backend,
                "ok": ok,
                "reason": reason,
                "granted_s": grant[1] if grant else 0.0,
                "consecutive_failures": acc.consecutive_failures,
                "last_used": acc.last_used,
                "hours_24h": acc.usage.hours_24h,
                "hours_7d": acc.usage.hours_7d,
                "starts_24h": acc.usage.starts_24h,
            }
        )
        if ok:
            usable.append(acc)
    usable.sort(key=lambda a: (a.consecutive_failures, a.last_used or 0.0, a.slug))
    rows.sort(key=lambda r: (not r["ok"], r["consecutive_failures"], r["slug"]))
    return (usable[0] if usable else None), rows


# ── 主决策 ──────────────────────────────────────────────────────────────────


def plan(
    now: float,
    cfg: RotationConfig,
    accounts: Iterable[AccountView],
    leases: Iterable[LeaseView],
    *,
    active_sessions: int | None = None,
    rescued_leases: Iterable[str] = (),
    backend_load: dict[str, dict[str, Any]] | None = None,
) -> Plan:
    """给出一轮轮转 + pool 应该执行的动作。

    ``active_sessions``：当前 active 后端上的会话/任务数；None 表示未知，
    此时 draining 只等硬上限（P0-2：``drain_timeout_s`` 不再触发 Stop，
    只作超期告警的预期时长）。

    ``rescued_leases``：控制器状态里已经抢救过的 lease id；同一租约不再
    发兜底动作，避免每 30 秒重复拉一次工作区。

    ``backend_load``：backend 名 → 负载快照（``load1`` / ``cpu`` /
    ``sessions`` / ``max_sessions``，以及控制器维护的连续计数
    ``hot_ticks`` / ``reject_ticks`` / ``mem_reject_ticks`` / ``low_since``
    和 ``connections``）。
    为 None 时 pool 分支整体跳过，轮转分支完全不受影响。

    顺序：先算轮转；本轮有任何轮转动作时 pool 让路（不扩容也不缩容）。
    只有轮转无动作时才计算 pool：先收尾已 draining 的成员（连接数归 0 或
    drain 超时 → StopLease），再缩容，最后扩容（每 tick 最多 1 台）。
    """
    accounts = list(accounts)
    leases = list(leases)
    out = _plan_rotation(
        now,
        cfg,
        accounts,
        leases,
        active_sessions=active_sessions,
        rescued_leases=rescued_leases,
    )
    if not cfg.enabled or not cfg.pool.enabled:
        return out
    # 轮转优先：只要本轮有动作（建 warm、drain、promote、stop、告警等），
    # pool 就整轮让路。
    if out.actions:
        return out
    out.pool = _pick_pool(leases)
    # 失联/失败的池成员当 tick 补位：不依赖任何负载信号，不等
    # hot_ticks/reject_ticks 攒够，也不等后端健康探测。
    replaced = _pool_replace_dead(out, now, cfg, accounts, leases)
    if replaced:
        out.actions += replaced
        out.reason = "pool replace lost"
        return out
    # 缺负载信号时跳过扩缩容，不影响任何轮转决策。
    if backend_load is None:
        return out
    _apply_pool(out, now, cfg, accounts, leases, backend_load)
    return out


def _plan_rotation(
    now: float,
    cfg: RotationConfig,
    accounts: list[AccountView],
    leases: list[LeaseView],
    *,
    active_sessions: int | None = None,
    rescued_leases: Iterable[str] = (),
) -> Plan:
    """纯轮转决策（原来的 ``plan()`` 主体）。"""
    out = Plan(now=now)
    if not cfg.enabled:
        out.reason = "rotation disabled"
        return out

    active = _pick_active(leases)
    warm = _pick_warm(leases)
    out.active, out.warm = active, warm
    # 近期失败过的 warm 账号不能在同一条决策里被再次选中；否则 warm bootstrap
    # 失败后会立即在同一账号上重试，连续撞 412/惩罚态。
    failed_warm_accounts = {
        lease.account
        for lease in leases
        if lease.role == ROLE_WARM and lease.status in (FAILED, LOST) and lease.account
    }

    # 旧租约 stop 后按策略释放 runtime；幂等，由执行器标记 unassigned。
    # 同一账号上已经有新的 holding 租约时绝不能 unassign：那会拔掉新执行端。
    live_accounts = {lease.account for lease in leases if _still_holding(lease) and lease.account}
    if cfg.unassign_after_s > 0:
        for lease in leases:
            if (
                lease.status == STOPPED
                and not lease.unassigned
                and lease.finished is not None
                and lease.account not in live_accounts
                and now - lease.finished >= cfg.unassign_after_s
            ):
                out.actions.append(UnassignLease(lease.id))

    # 部分完成的 handoff：Promote 落盘后会有两个 role=active；停掉旧的 holding
    # active，保证 StopLease 跨 tick 幂等地重试。
    if active is not None:
        for lease in leases:
            if (
                lease.role == ROLE_ACTIVE
                and lease.id != active.id
                and _still_holding(lease)
                and lease.status != STOPPING
            ):
                out.actions.append(StopLease(lease.id, False))
        if active.status == STOPPING:
            out.reason = "active stopping"
            return out

    # 没有 active：接 warm，或从零起一个。
    if active is None:
        if warm and warm.status == ACTIVE:
            out.actions += [Promote(warm.id, warm.name), ClearDraining(warm.name)]
            out.reason = "adopt ready warm"
        elif warm:
            if _warm_stuck(warm, now, cfg):
                out.actions.append(
                    Alert("successor_stuck", f"warm {warm.id} 仍未 READY（{warm.status}）")
                )
            out.reason = "wait for warm"
        else:
            # 兜底：没有 warm 就绪时，先看有没有健康的池租约能直接接管。
            # 池租约已在跑，直接提升比 bootstrap 更快，且不需要空闲账号
            #（账号全被池占满时 bootstrap 拿不到账号，只会报 no_account）。
            pool = _pick_pool_takeover(leases, now)
            if pool is not None:
                out.actions += [Promote(pool.id, pool.name), ClearDraining(pool.name)]
                out.reason = "adopt healthy pool"
            else:
                acc, rows = pick_account(now, cfg, accounts, leases, exclude=failed_warm_accounts)
                out.candidates = rows
                if acc:
                    grant = _granted_window(acc, cfg)
                    assert grant is not None
                    out.actions.append(CreateLease(acc.slug, acc.backend, grant[0], ROLE_ACTIVE))
                    out.reason = "bootstrap first lease"
                else:
                    out.actions.append(Alert("no_account", "没有可用账号"))
                    out.reason = "no account"
        return out

    # active 已经 failed/lost：有 warm 就直接接，没有就紧急拉起。
    if active.status in (FAILED, LOST):
        out.actions.append(Alert("active_lost", f"active {active.id} {active.status}"))
        if warm and warm.status == ACTIVE:
            out.actions += [Promote(warm.id, warm.name), ClearDraining(active.name)]
            out.reason = "failover to warm"
        elif warm:
            if _warm_stuck(warm, now, cfg):
                out.actions.append(
                    Alert("successor_stuck", f"warm {warm.id} 仍未 READY（{warm.status}）")
                )
            out.reason = "wait for warm after active loss"
        else:
            # 兜底：先看有没有健康的池租约能直接接管，再考虑 bootstrap。
            pool = _pick_pool_takeover(leases, now)
            if pool is not None:
                out.actions += [Promote(pool.id, pool.name), ClearDraining(active.name)]
                out.reason = "failover to healthy pool"
            else:
                acc, rows = pick_account(
                    now, cfg, accounts, leases, exclude={active.account} | failed_warm_accounts
                )
                out.candidates = rows
                if acc:
                    grant = _granted_window(acc, cfg)
                    assert grant is not None
                    out.actions.append(CreateLease(acc.slug, acc.backend, grant[0], ROLE_ACTIVE))
                    out.reason = "emergency create after active loss"
                else:
                    out.actions.append(Alert("no_account", "active 丢失且没有可用账号"))
                    out.reason = "no account after loss"
        return out

    if active.status == STARTING:
        out.reason = "active starting"
        return out

    # 后继已经没救：清掉 draining，回到“继续用当前”的状态。
    failed_warm = [
        lease for lease in leases if lease.role == ROLE_WARM and lease.status in (FAILED, LOST)
    ]
    if failed_warm:
        lease = failed_warm[-1]
        out.actions.append(Alert("successor_failed", f"warm {lease.id} {lease.status}"))
    if active.draining and not (warm and warm.status in (STARTING, ACTIVE)):
        out.actions.append(
            Alert("draining_without_successor", "后继失败，取消 draining，继续使用当前 lease")
        )
        out.actions.append(ClearDraining(active.name))

    if warm and warm.status == STARTING:
        if _warm_stuck(warm, now, cfg):
            out.actions.append(
                Alert("successor_stuck", f"warm {warm.id} 仍未 READY（{warm.status}）")
            )
        out.reason = "warm starting"
        return out

    # 后继 READY：先 draining，排空后 Promote + Stop。
    if warm and warm.status == ACTIVE:
        if not active.draining:
            out.actions.append(MarkDraining(active.id, active.name))
            out.reason = "successor ready -> drain"
            return out
        # P0-2：drain_timeout_s 不再触发 Stop，只是“预期排空时长”。
        # 交接条件只剩两条：会话数归零（任何时刻），或硬上限到点。
        elapsed = (now - active.draining_since) if active.draining_since is not None else 0.0
        by_count = active_sessions is not None and active_sessions <= 0
        hard_cap: float | None = None
        if active.draining_since is not None:
            hard_cap = active.draining_since + cfg.drain_max_s
        if active.expires_at is not None:
            expiry_cap = active.expires_at - cfg.drain_min_remaining_s
            hard_cap = expiry_cap if hard_cap is None else min(hard_cap, expiry_cap)
        over_cap = hard_cap is not None and now >= hard_cap
        drained = by_count or over_cap
        if drained:
            out.actions += [
                Promote(warm.id, warm.name),
                StopLease(active.id, False),
                ClearDraining(active.name),
            ]
            out.reason = "handoff complete"
        else:
            out.reason = "draining"
            if active.draining_since is not None and elapsed >= cfg.drain_timeout_s:
                # 超过预期排空时长仍有会话（或读不到数）：告警，不停。
                # 消息里不带 elapsed 秒数，借 _record_alert 的连续去重。
                out.actions.append(
                    Alert(
                        "draining_overdue",
                        f"draining 超时未排空 lease={active.id} backend={active.name} "
                        f"sessions={active_sessions}",
                    )
                )
        return out

    # 没有 ready 的后继：临期才拉起，避免长期占两个 runtime。
    remaining = None if active.expires_at is None else active.expires_at - now
    if remaining is None or remaining > cfg.lead_s:
        out.reason = "healthy" if remaining is None else f"healthy, remaining={remaining:.0f}s"
        return out

    acc, rows = pick_account(
        now, cfg, accounts, leases, exclude={active.account} | failed_warm_accounts
    )
    out.candidates = rows
    if acc:
        grant = _granted_window(acc, cfg)
        assert grant is not None
        out.actions.append(CreateLease(acc.slug, acc.backend, grant[0], ROLE_WARM))
        out.reason = f"create successor, remaining={remaining:.0f}s"
    else:
        out.actions.append(Alert("no_successor", "临期但没有可用账号"))
        # 兜底：本轮 pick_account 没拿到账号，且没有 STARTING/ACTIVE 的 warm
        # （走到这里 warm 必为空），旧租约会在 lead_s 内自然断掉。此时先
        # best-effort 抢救工作区，宁可多拉一次也不要白白丢掉未提交内容。
        # 阈值就是 lead_s，不再引入新配置；去重由控制器传入的已抢救集合做。
        done = set(rescued_leases)
        if warm is None and active.id and active.name and active.id not in done:
            out.actions.append(FallbackRescue(active.id, active.name))
        out.reason = "no successor account"
    return out


# ── pool 扩缩容 ─────────────────────────────────────────────────────────────


def _pool_replace_dead(
    out: Plan,
    now: float,
    cfg: RotationConfig,
    accounts: list[AccountView],
    leases: list[LeaseView],
) -> list[Any]:
    """pool 成员 lost/failed 时当 tick 补一台（每 tick 最多 1 台）。

    失联成员的 backend 不能再被选：它刚刚失败，立刻在同账号重试只会再撞
    一次 412；候选评估表照常回填到 plan.candidates 供排障。已有 STARTING
    的 pool 成员时不重复补（bootstrap 可能只是慢，不是死）。
    """
    dead = [lease for lease in leases if lease.role == ROLE_POOL and lease.status in (LOST, FAILED)]
    if not dead:
        return []
    if any(lease.role == ROLE_POOL and lease.status == STARTING for lease in leases):
        return []
    if _in_rotation_lead_window(out.active, out.warm, now, cfg):
        return []
    failed_accounts = {lease.account for lease in dead if lease.account}
    acc, rows = pick_account(now, cfg, accounts, leases, exclude=failed_accounts)
    out.candidates = rows
    if acc is None:
        return [Alert("pool_replace_no_account", "池成员失联但没有可用账号补位")]
    grant = _granted_window(acc, cfg)
    if grant is None:  # pragma: no cover - pick_account 已过滤预算不足
        return [Alert("pool_replace_no_account", "池成员失联但预算不足")]
    return [CreateLease(acc.slug, acc.backend, grant[0], ROLE_POOL)]


def _pool_drain_actions(
    now: float,
    cfg: RotationConfig,
    pool: list[LeaseView],
    backend_load: dict[str, dict[str, Any]],
) -> list[Any]:
    """已 draining 的 pool 成员：连接数归 0 或超时后 Stop。

    active 永远不在这个列表里（pool 由 ``_pick_pool`` 限定 role=pool）。
    连接数未知时只按 pool.drain_timeout_s 计时，宁可多等。
    """
    actions: list[Any] = []
    for lease in pool:
        # 只有仍在服务的 ACTIVE 成员需要 Stop；STOPPING 说明上一轮已经发过
        # Stop（只是状态还没落稳），终态成员更不能再发一次。
        if not lease.draining or lease.status != ACTIVE:
            continue
        connections = _entry_number(backend_load.get(lease.name), "connections")
        drained = connections is not None and connections <= 0
        if not drained and lease.draining_since is not None:
            drained = now - lease.draining_since >= cfg.pool.drain_timeout_s
        if drained:
            actions.append(StopLease(lease.id, False))
    return actions


def _pool_globally_hot(
    active: LeaseView | None,
    pool: list[LeaseView],
    backend_load: dict[str, dict[str, Any]],
    cfg: RotationConfig,
) -> bool:
    """全局门：active 或任一在池后端还热/在拒接时，一律不缩容。

    与扩容的 OR 门对称——热就扩，热就不缩。只看后端快照证据（连续 tick
    超阈值、连续 load 拒接或连续内存拒 admit），读不到时返回 False
    （未知不算热证据）。
    """
    names = [active.name] if active is not None and active.name else []
    names += [lease.name for lease in pool]
    return any(
        _pool_hot(backend_load.get(name), cfg)
        or _pool_rejected(backend_load.get(name))
        or _pool_memory_rejected(backend_load.get(name))
        for name in names
    )


def _pool_age_s(lease: LeaseView, now: float) -> float | None:
    """由 expires_at 反推建租约时间（TTL 11h）后的年龄；推不出返回 None。"""
    if lease.expires_at is None:
        return None
    expires = float(lease.expires_at)
    if not math.isfinite(expires):
        return None
    return now - (expires - POOL_LEASE_TTL_S)


def _pool_scale_in(
    now: float,
    cfg: RotationConfig,
    active: LeaseView | None,
    pool: list[LeaseView],
    backend_load: dict[str, dict[str, Any]],
) -> MarkDraining | None:
    """全部 pool 后端持续低负载且会话数低于上限一半 → 挑最闲的成员 drain。

    三条守门（全部满足才缩）：
    1. 全局不热（active 与所有在池后端都不 hot / rejected）；
    2. 成员寿命 >= 30 分钟（expires_at - 11h 反推，推算不到就不缩）；
    3. 候选没有活连接（connections == 0，未知也不缩）。

    同一时间只允许一个 pool 成员处于 draining/stopping，避免连续缩容把池
    抽空；active 不在候选里，所以轮转主链路不受影响。
    """
    if _pool_globally_hot(active, pool, backend_load, cfg):
        return None
    candidates: list[LeaseView] = []
    for lease in pool:
        if lease.status != ACTIVE or lease.draining:
            continue
        age = _pool_age_s(lease, now)
        if age is not None and age >= POOL_MIN_AGE_S:
            candidates.append(lease)
    if not candidates:
        return None
    # 已有成员在退出：先等它走完，本轮不再挑第二个。
    if any(lease.draining or lease.status == STOPPING for lease in pool):
        return None
    if not all(_pool_low_enough(backend_load.get(lease.name), cfg, now) for lease in candidates):
        return None

    def _cost(lease: LeaseView) -> tuple[float, float, str]:
        entry = backend_load.get(lease.name)
        ratio = load_per_cpu(entry)
        sessions = _entry_number(entry, "sessions")
        return (ratio if ratio is not None else 0.0, sessions or 0.0, lease.name)

    target = min(candidates, key=_cost)
    return MarkDraining(target.id, target.name)


def _pool_scale_out(
    now: float,
    cfg: RotationConfig,
    accounts: list[AccountView],
    leases: list[LeaseView],
    pool: list[LeaseView],
    active: LeaseView | None,
    backend_load: dict[str, dict[str, Any]],
) -> list[Any]:
    """扩容 1 台 pool（每 tick 最多 1 台）。

    触发条件（任一）：
    * 任一在池后端每核 load 连续 ``scale_out_ticks`` 个 tick 超阈值；
    * 任一在池后端连续 ``POOL_REJECT_TICKS`` 个 tick 因 load 拒新会话；
    * 任一在池后端连续 ``POOL_MEM_REJECT_TICKS`` 个 tick 因内存被拒 admit。

    从 hot_all 改为 hot_any：热端必须能单独拉起池，不能被一个凉端否决。
    starting / lead 窗口 / 每 tick 1 台 / 账号天花板 / 失败账号不重选等
    守门全部保留，一条不松。

    pool 不设固定上限：成员数只受空闲账号数约束（账号总数 - active -
    warm - 已有 pool 成员），所以 4 个账号时无 warm 最多 3 个成员、有 warm
    最多 2 个。任何 pool 成员还在 starting 或轮转 lead 窗口内都不扩容。
    """
    if any(lease.status == STARTING for lease in pool):
        return []
    if _in_rotation_lead_window(active, _pick_warm(leases), now, cfg):
        return []

    serving = _pool_serving_backends(active, pool)
    if not serving:
        return []
    entries = [backend_load.get(name) for name in serving]
    hot_any = any(_pool_hot(entry, cfg) for entry in entries)
    rejected_any = any(_pool_rejected(entry) for entry in entries)
    memory_rejected_any = any(_pool_memory_rejected(entry) for entry in entries)
    if not hot_any and not rejected_any and not memory_rejected_any:
        return []

    # pool 扩张失败过的账号当轮不重选，避免连续撞 412。holding 的账号
    # 由 pick_account 自己排除（pool 租约也是 holding）。
    failed_pool_accounts = {
        lease.account
        for lease in leases
        if lease.role == ROLE_POOL and lease.status in (FAILED, LOST) and lease.account
    }
    acc, rows = pick_account(now, cfg, accounts, leases, exclude=failed_pool_accounts)
    if acc is None:
        # 账号已经全部被 active/warm/pool 占满 = 池到自然上限，静默不扩；
        # 还有空闲账号但不可用（冷却/预算/停用）才值得告警。
        occupied = {lease.account for lease in leases if _still_holding(lease)}
        has_idle = any(acc_view.enabled and acc_view.slug not in occupied for acc_view in accounts)
        if not has_idle:
            return []
        return [Alert("pool_no_account", "池负载高但没有可用账号")]
    grant = _granted_window(acc, cfg)
    if grant is None:  # pragma: no cover - pick_account 已过滤预算不足
        return [Alert("pool_no_account", "池负载高但没有可用账号（预算不足）")]
    return [CreateLease(acc.slug, acc.backend, grant[0], ROLE_POOL)]


def _apply_pool(
    out: Plan,
    now: float,
    cfg: RotationConfig,
    accounts: list[AccountView],
    leases: list[LeaseView],
    backend_load: dict[str, dict[str, Any]],
) -> None:
    """在轮转无动作时计算 pool 动作，直接写进 ``out``。"""
    pool = out.pool
    stops = _pool_drain_actions(now, cfg, pool, backend_load)
    if stops:
        out.actions += stops
        out.reason = "pool drain complete"
        return

    if _in_rotation_lead_window(out.active, out.warm, now, cfg):
        out.reason = "pool yield to rotation lead"
        return

    draining = _pool_scale_in(now, cfg, out.active, pool, backend_load)
    if draining is not None:
        out.actions.append(draining)
        out.reason = "pool scale in"
        return

    scale_out = _pool_scale_out(now, cfg, accounts, leases, pool, out.active, backend_load)
    if scale_out:
        out.actions += scale_out
        out.reason = "pool scale out"
        return
    # 没有 pool 动作时保留轮转给出的 reason（通常是 healthy）。


# ── 滚动用量账本 ────────────────────────────────────────────────────────────


class UsageLedger:
    """按小时桶记录 runtime 实际存活时长；用于 24h/7d 滑动窗口。

    Google 的配额不透明，这里记录的是“我们把 runtime 占了多久”，
    包括 warm-up 和 stop 后未 unassign 的时间。
    """

    def __init__(
        self, buckets: dict[int, float] | None = None, starts: Iterable[float] = ()
    ) -> None:
        self.buckets: dict[int, float] = {int(k): float(v) for k, v in (buckets or {}).items()}
        self.starts: list[float] = [float(x) for x in starts]

    @staticmethod
    def _hour(ts: float) -> int:
        return int(math.floor(ts / 3600.0))

    def record_start(self, now: float) -> None:
        self.starts.append(float(now))

    def record_runtime(self, start: float, end: float) -> None:
        """把 [start, end] 按小时切分累加；用于 lease stop 时结算。"""
        if end <= start:
            return
        h = self._hour(start)
        cur = float(start)
        while cur < end:
            boundary = (h + 1) * 3600.0
            seg_end = min(float(end), boundary)
            self.buckets[h] = self.buckets.get(h, 0.0) + (seg_end - cur)
            cur = seg_end
            h += 1

    def _prune(self, now: float) -> None:
        cutoff7 = now - 7 * 86400.0
        self.buckets = {h: v for h, v in self.buckets.items() if (h + 1) * 3600.0 > cutoff7}
        cutoff1 = now - 86400.0
        self.starts = [s for s in self.starts if s > cutoff1]

    def snapshot(self, now: float) -> Usage:
        self._prune(now)
        cutoff24 = now - 86400.0
        cutoff7 = now - 7 * 86400.0
        # 边界小时按重叠比例分摊；只取整桶会让 24h/7d 预算最多多算一小时。
        h24 = self._window_seconds(cutoff24, now) / 3600.0
        h7 = self._window_seconds(cutoff7, now) / 3600.0
        return Usage(hours_24h=h24, hours_7d=h7, starts_24h=len(self.starts))

    def _window_seconds(self, start: float, end: float) -> float:
        total = 0.0
        for h, seconds in self.buckets.items():
            bstart, bend = h * 3600.0, (h + 1) * 3600.0
            overlap = max(0.0, min(bend, end) - max(bstart, start))
            if overlap:
                total += float(seconds) * overlap / 3600.0
        return total

    def to_dict(self) -> dict[str, Any]:
        return {
            "buckets": {str(k): v for k, v in sorted(self.buckets.items())},
            "starts": list(self.starts),
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any] | None) -> UsageLedger:
        d = d or {}
        return cls(buckets=d.get("buckets") or {}, starts=d.get("starts") or ())
