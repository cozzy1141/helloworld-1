#!/usr/bin/env python3
"""Provider 状态发布与发现（冻结契约，admin UI / bridge UI lane 共用口径）。

契约（不得单方修改；与 bridge dash 侧同一口径）：

* Provider 状态 JSON::

      {provider, kind: resident|leased, updated_at,
       backends: [{name, state, health_ok, load, mem_pct,
                   sessions: {active, max},
                   lease: {role, remaining_s, expires_at}|null,
                   balance: {amount, currency, runway_h}|null,
                   region, size, instance_id}],
       events: [{ts, event, backend, detail}]}

  ``sessions.max`` 在容量未知时为 ``null``（不得以 0 冒充容量）；有真实
  容量来源时才写正整数。

  可选扩展字段（向后兼容，bridge 解析时应忽略未知字段）：
  ``backends[].migration_gate``（resident 迁移门布尔值）、
  ``backends[].telemetry``（executor 遥测快照扩展：nullable 原始字段 +
  source/synthetic/captured_at_ms；陈旧由读侧按 captured_at_ms 评估，
  发布方不持久化 stale 布尔）、``backends[].lease.activated_at`` /
  ``reclaimed_at`` / ``reclaim_reason`` / ``alive_s``（租约启用/回收时间与
  原因/存活时长扩展；缺失保持 0/空/null）、``backends[].degraded`` / 顶层
  ``stale`` / ``degraded``（聚合时由 admin 标注，发布方不写）。事件行可带
  ``instance_id``：发布方给出 lease/slot
  唯一标识后，同名 backend（例如多个槽位都注册为裸 ``kaggle``）也能逐个
  追踪；``backend`` 字段始终只是展示名。health 事件行还可带 ``suppressed``
  （被抑制未记录的重复观测次数），仅在 ``health_ok`` 值未变时累计。

* 日志字段：``{ts, level, provider, backend, kind, event, session_id?, msg}``，
  ``event ∈ onboard|register|health|drain|migrate|offboard|error|info``。

发布方（leased 控制器 colab/kaggle/modelscope、resident provisioner）统一经
:func:`publish_status` 或 :class:`ProviderStatusPublisher` 写状态文件：
原子写（临时文件 + ``os.replace``）、``updated_at`` 心跳、事件流随状态同文件
滚动保留。文件落点约定为 ``<provider-status-dir>/<provider>.json``；目录解析
优先级：显式参数 > ``COLAB_LAB_PROVIDER_STATUS_DIR`` > 偏好目录下的
``provider-status/`` > ``config.state_dir()/provider-status``。

读取方（admin pools API）经 :func:`discover_status_docs` 扫描目录，再用
:func:`mark_stale` 标注：``updated_at`` 距今 >120s 判 stale 并标 degraded。

本模块只用标准库，不读写任何凭据。
"""

from __future__ import annotations

import json
import logging
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

HARNESS_DIR = Path(__file__).resolve().parent
if str(HARNESS_DIR) not in sys.path:
    sys.path.insert(0, str(HARNESS_DIR))

import disk_guard as dg  # noqa: E402

#: 每个状态文件的 ENOSPC 容错写封装缓存（发布失败降级内存态，恢复后自动补写）。
_WRITERS: dict[str, dg.ResilientStateWriter] = {}
_WRITERS_LOCK = threading.Lock()


def _writer_for(path: Path) -> dg.ResilientStateWriter:
    key = str(path)
    with _WRITERS_LOCK:
        w = _WRITERS.get(key)
        if w is None:
            w = dg.ResilientStateWriter(
                key,
                label="provider status",
                serialize=lambda doc: json.dumps(
                    doc, ensure_ascii=False, indent=1, allow_nan=False
                ).encode("utf-8"),
            )
            _WRITERS[key] = w
        return w

PROVIDER_KINDS = ("resident", "leased")
LOG_EVENTS = frozenset(
    {"onboard", "register", "health", "drain", "migrate", "offboard", "error",
     "info", "overflow"}
)
EVENTS = LOG_EVENTS
STALE_S = 120
MAX_EVENTS = 100
#: 同一 lease/slot 同状态 health 事件的硬下限（秒）：窗口内最多一条，
#: 其余重复观测只累计 ``suppressed`` 计数（状态翻转不受此限，见下）。
HEALTH_EVENT_MIN_INTERVAL_S = 60
#: 稳定状态汇总周期（秒）：窗口内的重复观测不写行，只在最近一条 health
#: 事件上累加 suppressed；到点写一条带「此前 N 次未记录」的汇总行。
#: 为什么不能只用 60s：控制器 tick 约 60–68s，窗口等于 tick 时几乎每拍都在
#: 窗口外，等于没有抑制（kaggle-controller.log 涨到 68M 的直接机制）。
#: **状态翻转必须立即记录**，只受 MIN_INTERVAL 约束的是"同值重复"。
HEALTH_EVENT_ROLLUP_S = 300
DEFAULT_STATUS_DIRNAME = "provider-status"
ENV_STATUS_DIR = "COLAB_LAB_PROVIDER_STATUS_DIR"

_PROVIDER_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_TERMINAL_STATES = frozenset({"stopped", "lost", "failed", "dead", "offboarded"})
_ACTIVE_STATES = frozenset({"active", "running", "online", "ready", "serving"})


def _number(value: Any, default: float = 0.0) -> float:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out


def _int_or_none(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def _float_or_none(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out


def _bool_or_none(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    return None


def valid_provider_name(provider: Any) -> bool:
    return bool(_PROVIDER_RE.match(str(provider or "").strip().lower()))


def default_status_dir(preferred: str | Path | None = None) -> Path:
    """状态目录解析：显式偏好目录 > 环境变量 > config.state_dir()。

    ``preferred`` 一般是控制器已有的状态目录（如 ``account_state_dir()`` 或
    公开租约文件的父目录）；其下加 ``provider-status/`` 子目录，测试用临时
    目录即天然隔离。环境变量优先级高于偏好目录，便于部署统一收口。
    """
    override = os.environ.get(ENV_STATUS_DIR, "").strip()
    if override:
        return Path(override).expanduser()
    if preferred:
        return Path(preferred).expanduser() / DEFAULT_STATUS_DIRNAME
    try:
        import config

        return config.state_dir() / DEFAULT_STATUS_DIRNAME
    except Exception:  # noqa: BLE001 — 无 config 时退回约定默认路径
        return Path.home() / ".local" / "state" / "colab-lab" / DEFAULT_STATUS_DIRNAME


def status_path_for(
    provider: str, status_dir: str | Path | None = None, *, preferred: str | Path | None = None
) -> Path:
    name = str(provider or "").strip().lower()
    if not valid_provider_name(name):
        raise ValueError(f"非法 provider 名：{provider!r}")
    base = Path(status_dir).expanduser() if status_dir else default_status_dir(preferred)
    return base / f"{name}.json"


def _resolve_publish_path(
    provider: str,
    first: str | Path | None,
) -> Path:
    """publish 的首参可为目录、文件路径或 None。"""
    if first is None:
        return status_path_for(provider)
    p = Path(first).expanduser()
    if p.suffix == ".json":
        return p
    return p / f"{str(provider).strip().lower()}.json"


# —— 归一化（发布与读取共用同一套，保证契约字段恒在）——


def normalize_backend(raw: Any, *, now: float | None = None) -> dict[str, Any] | None:
    """把任意后端行归一到冻结契约字段；无名后端返回 None。"""
    if not isinstance(raw, dict):
        return None
    name = str(
        raw.get("name") or raw.get("backend") or raw.get("id") or raw.get("instance_id") or ""
    ).strip()
    if not name:
        return None
    now_f = time.time() if now is None else float(now)
    state = str(raw.get("state") or raw.get("status") or "").strip().lower()

    health_ok = _bool_or_none(raw.get("health_ok"))
    if health_ok is None and raw.get("probe_failures") is not None:
        health_ok = int(_number(raw.get("probe_failures"), 0)) == 0 and state not in (
            "lost",
            "failed",
        )
    if health_ok is None and isinstance(raw.get("degraded"), bool):
        health_ok = not raw["degraded"]

    sessions_raw = raw.get("sessions") if isinstance(raw.get("sessions"), dict) else {}
    active = _int_or_none(
        sessions_raw.get("active", raw.get("sessions_active", raw.get("session_count")))
    )
    smax = _int_or_none(sessions_raw.get("max", raw.get("sessions_max", raw.get("max_sessions"))))
    # 容量未知/旧发布方写 0：按契约上报 null，不能用 0 冒充真实容量。
    if smax is not None and smax <= 0:
        smax = None

    lease_raw = raw.get("lease") if isinstance(raw.get("lease"), dict) else None
    expires_at = _int_or_none((lease_raw or {}).get("expires_at", raw.get("expires_at")))
    _lifecycle_keys = ("activated_at", "reclaimed_at", "reclaim_reason", "alive_s")
    _has_lifecycle = any(
        key in (lease_raw or {}) or key in raw for key in _lifecycle_keys
    )
    lease: dict[str, Any] | None = None
    if lease_raw is not None or expires_at or _has_lifecycle:
        remaining = _int_or_none((lease_raw or {}).get("remaining_s"))
        if remaining is None and expires_at:
            remaining = max(0, expires_at - int(now_f))
        lease = {
            "role": str((lease_raw or {}).get("role") or raw.get("role") or ""),
            "remaining_s": remaining,
            "expires_at": expires_at or 0,
        }
        # 可选生命周期扩展：只在发布方提供时保留，不改变旧发布方（如 kaggle）
        # 的精确字段集合；缺失不伪造 0/假时长。
        for key in ("activated_at", "reclaimed_at"):
            src = lease_raw or {}
            if key in src or key in raw:
                val = _int_or_none(src.get(key, raw.get(key)))
                lease[key] = max(0, val) if val is not None else 0
        src = lease_raw or {}
        if "reclaim_reason" in src or "reclaim_reason" in raw:
            lease["reclaim_reason"] = str(
                src.get("reclaim_reason", raw.get("reclaim_reason")) or ""
            )[:200]
        if "alive_s" in src or "alive_s" in raw:
            alive = _int_or_none(src.get("alive_s", raw.get("alive_s")))
            lease["alive_s"] = max(0, alive) if alive is not None else None

    balance_raw = raw.get("balance") if isinstance(raw.get("balance"), dict) else None
    balance: dict[str, Any] | None = None
    if balance_raw is not None:
        balance = {
            "amount": _float_or_none(balance_raw.get("amount")),
            "currency": str(balance_raw.get("currency") or ""),
            "runway_h": _float_or_none(balance_raw.get("runway_h")),
        }

    out: dict[str, Any] = {
        "name": name,
        "state": state,
        "health_ok": health_ok,
        "load": _float_or_none(raw.get("load")),
        "mem_pct": _float_or_none(raw.get("mem_pct")),
        # 缺失/未知的 active 保持 null（no_data），绝不用 0 冒充真实会话数；
        # 显式 0 仍原样保留。
        "sessions": {"active": active, "max": smax},
        "lease": lease,
        "balance": balance,
        "region": str(raw.get("region") or ""),
        "size": str(raw.get("size") or ""),
        "instance_id": str(raw.get("instance_id") or raw.get("id") or ""),
    }
    migration_gate = _bool_or_none(raw.get("migration_gate"))
    if migration_gate is not None:
        out["migration_gate"] = migration_gate
    # COLAB-REPLENISH-R8: colab 归属字段（active/creating/failed/lost 按 colab 归属）。
    for key in ("colab", "colab_account", "colab_attribution", "account"):
        if key in raw and raw.get(key) is not None:
            out["colab_attribution"] = str(raw.get(key))
            break
    state = str(raw.get("state") or raw.get("status") or "").strip().lower()
    if state in ("active", "creating", "failed", "lost"):
        out["colab_state"] = state
    # 可选扩展：executor 遥测快照（bridge 忽略未知字段；这里保留归一化
    # 形态，缺失值恒为 null，不把缺失伪造成 0）。
    telemetry_raw = raw.get("telemetry")
    if isinstance(telemetry_raw, dict):
        try:
            import executor_telemetry

            out["telemetry"] = executor_telemetry.normalize_snapshot(telemetry_raw)
        except Exception:  # noqa: BLE001 — 扩展解析失败不影响冻结契约字段
            pass
    return out


def normalize_event(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    event = str(raw.get("event") or "").strip().lower()
    if event not in LOG_EVENTS:
        event = "info"
    row: dict[str, Any] = {
        "ts": int(_number(raw.get("ts"), 0)),
        "event": event,
        "backend": str(raw.get("backend") or raw.get("name") or ""),
        "detail": str(raw.get("detail") or "")[:500],
    }
    # 可选扩展：lease/slot 唯一标识。同名 backend 的差分/限频都靠它，
    # 老文档没有该字段时退回 backend 名，行为与旧版一致。
    instance_id = str(raw.get("instance_id") or "").strip()
    if instance_id:
        row["instance_id"] = instance_id
    # 可选扩展：被抑制未记录的重复 health 观测次数（只出现在 health 行上）。
    # 让"同槽同状态只记一条"不丢量：稳定期到底重复了多少次仍可读。
    suppressed = _int_or_none(raw.get("suppressed"))
    if suppressed:
        row["suppressed"] = int(suppressed)
    return row


def normalize_status_doc(raw: Any, *, now: float | None = None) -> dict[str, Any] | None:
    """把任意文档归一为冻结契约形态；provider/kind 不合法返回 None。"""
    if not isinstance(raw, dict):
        return None
    provider = str(raw.get("provider") or "").strip().lower()
    if not valid_provider_name(provider):
        return None
    kind = str(raw.get("kind") or "leased").strip().lower()
    if kind not in PROVIDER_KINDS:
        kind = "leased"
    backends = []
    for row in raw.get("backends") or []:
        backend = normalize_backend(row, now=now)
        if backend is not None:
            backends.append(backend)
    events = []
    for row in raw.get("events") or []:
        event = normalize_event(row)
        if event is not None:
            events.append(event)
    # 可选内部扩展：待上报的重复 health 观测计数（lease/slot 追踪键 → N）。
    # 只影响日志抑制口径，读取方（admin/bridge）忽略即可。
    health_suppressed: dict[str, int] = {}
    raw_suppressed = raw.get("health_suppressed")
    if isinstance(raw_suppressed, dict):
        for key, value in raw_suppressed.items():
            identity = str(key or "").strip()
            count = _int_or_none(value)
            if identity and count and count > 0:
                health_suppressed[identity] = int(count)
    doc: dict[str, Any] = {
        "provider": provider,
        "kind": kind,
        "updated_at": int(_number(raw.get("updated_at") or raw.get("updated"), 0)),
        "backends": backends,
        "events": events[-MAX_EVENTS:],
    }
    if health_suppressed:
        doc["health_suppressed"] = health_suppressed
    return doc


def resident_readiness(backend: Any) -> dict[str, Any]:
    """resident 等价三件套：健康 200 / 真会话 / 迁移门。

    - health_200：后端 ``health_ok`` 为真（发布方用真实健康探针结果填充）。
    - real_session：``sessions.active > 0``。
    - migration_gate：后端显式 ``migration_gate`` 布尔（发布方在旧后端排空、
      新后端就绪的迁移检查点置位；未提供则 None 显示为未知）。
    """
    row = backend if isinstance(backend, dict) else {}
    sessions = row.get("sessions") if isinstance(row.get("sessions"), dict) else {}
    active = sessions.get("active")
    real_session: bool | None = None if active is None else int(_number(active, 0)) > 0
    return {
        "health_200": _bool_or_none(row.get("health_ok")),
        "real_session": real_session,
        "migration_gate": _bool_or_none(row.get("migration_gate")),
    }


# —— 日志契约 ——


def make_log_record(
    *,
    level: str,
    provider: str,
    backend: str,
    kind: str,
    event: str,
    msg: str,
    session_id: str | None = None,
    instance_id: str | None = None,
    suppressed: int = 0,
    ts: float | int | None = None,
) -> dict[str, Any]:
    """构造冻结契约日志行；event 不在词表内直接抛错（防口径漂移）。

    ``instance_id`` 是可选扩展：lease/slot 唯一标识，便于同名 backend
    （多个槽位都叫 ``kaggle``）的日志逐槽位读取；``backend`` 仍只展示。
    """
    event_name = str(event or "").strip().lower()
    if event_name not in LOG_EVENTS:
        raise ValueError(f"未知日志 event：{event!r}（词表：{sorted(LOG_EVENTS)}）")
    kind_name = str(kind or "leased").strip().lower()
    if kind_name not in PROVIDER_KINDS:
        kind_name = "leased"
    record: dict[str, Any] = {
        "ts": int(time.time() if ts is None else ts),
        "level": str(level or "INFO").upper(),
        "provider": str(provider or ""),
        "backend": str(backend or ""),
        "kind": kind_name,
        "event": event_name,
        "msg": str(msg or "")[:1000],
    }
    if instance_id:
        record["instance_id"] = str(instance_id)
    if suppressed:
        record["suppressed"] = int(suppressed)
    if session_id:
        record["session_id"] = str(session_id)
    return record


_LEVELS = {"DEBUG": logging.DEBUG, "INFO": logging.INFO, "WARNING": logging.WARNING,
           "ERROR": logging.ERROR, "CRITICAL": logging.CRITICAL}


def emit_log_record(record: dict[str, Any], logger: logging.Logger | None = None) -> None:
    """把契约日志行经 logging_setup 的 logger 发出（未配置 handler 时静默）。

    ``session_id`` 是标识而非凭据：经 logging_setup 出口时不被当作秘密脱敏
    （见 logging_setup 对该键名的豁免），其余字段照常脱敏。
    """
    if logger is None:
        try:
            import logging_setup

            logger = logging_setup.get_logger("provider_status")
        except Exception:  # noqa: BLE001
            logger = logging.getLogger("colab_lab.provider_status")
    level = _LEVELS.get(str(record.get("level") or "INFO").upper(), logging.INFO)
    extra: dict[str, Any] = {
        "provider": record.get("provider", ""),
        "backend": record.get("backend", ""),
        "kind": record.get("kind", ""),
    }
    if record.get("session_id"):
        extra["session_id"] = record["session_id"]
    if record.get("instance_id"):
        extra["instance_id"] = record["instance_id"]
    try:
        import logging_setup

        extra = logging_setup.make_extra(event=str(record.get("event") or "info"), **extra)
    except Exception:  # noqa: BLE001 — 无 logging_setup 时裸 extra 亦可
        extra["event"] = record.get("event", "info")
    logger.log(level, str(record.get("msg") or ""), extra=extra)


def backend_identity(backend: Any) -> str:
    """返回后端的追踪键：lease/slot 唯一标识优先，``name`` 只作展示。

    ``instance_id`` 是发布方填的租约/运行时唯一值（kaggle 为 claim lease_id，
    colab 为 runtime id）。5 个 kaggle 槽位都注册为裸 ``kaggle`` 时，name
    完全相同；若仍按 name 差分，5 条后端会塌成 1 条，health 在任意两条之间
    翻转，每个 tick 都误报一次 health 事件（68M 日志噪音的根因）。

    旧文档/旧发布方没有 ``instance_id`` 时退回 ``name``，保持向后兼容。
    """
    row = backend if isinstance(backend, dict) else {}
    return str(row.get("instance_id") or "").strip() or str(row.get("name") or "").strip()


def _event_identity(event: Any) -> str:
    row = event if isinstance(event, dict) else {}
    return str(row.get("instance_id") or "").strip() or str(row.get("backend") or "").strip()


def _last_health_event(events: Any, identity: str) -> dict[str, Any] | None:
    """返回该 lease/slot 最近一条 health 事件行；没有则 None。

    返回整行（而不只是 detail）以便同时读 ``ts``（限频窗口）与 ``suppressed``
    （上一次已上报的未记录次数）；待上报计数另存文档顶层 ``health_suppressed``。
    """
    for event in reversed(list(events or [])):
        if not isinstance(event, dict) or event.get("event") != "health":
            continue
        if _event_identity(event) != identity:
            continue
        return event
    return None


def _load_doc(path: Path) -> dict[str, Any] | None:
    try:
        doc = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return normalize_status_doc(doc)


def _transition_events(
    prev: Any,
    cur: list[dict[str, Any]],
    *,
    ts: int,
    prev_events: Any = None,
    health_min_interval_s: float = HEALTH_EVENT_MIN_INTERVAL_S,
    health_rollup_s: float = HEALTH_EVENT_ROLLUP_S,
    health_pending: dict[str, int] | None = None,
) -> list[dict[str, Any]]:
    """由前后后端快照差分出生命周期事件（发布点统一生成，控制器无需逐点埋点）。

    差分键是 :func:`backend_identity`（lease/slot 唯一标识），不是展示名：
    同名 backend 各自独立差分，不会互相塌陷。health 事件的口径：

    * **翻转立即记录**：detail（``health_ok=True/False``）与最近一条已记录行
      不同 → 立即写一条，不受限频窗口约束（旧实现把翻转也压在 300s 窗口里，
      真翻转会等到窗口后甚至丢失）。
    * **同值重复抑制 + 计数**：同槽同状态在 ``health_min_interval_s``（60s）内
      只允许一条；窗口内重复观测不写行，只在 ``health_pending[identity]`` 里
      累计。超过 ``health_rollup_s``（300s）写一条汇总行，行上带
      ``suppressed``（此前 N 次未记录），随后计数清零。
    * 计数与"已上报"分开存：``suppressed`` 是事件行上的**已上报**值（不可变），
      ``health_pending`` 是文档顶层的**待上报**计数；不共用同一字段，避免下一
      次汇总把已上报的 N 再数一遍。
    * 健康状态本身仍每拍实时写在 backends[].health_ok，不因抑制丢状态。
    """
    events: list[dict[str, Any]] = []

    def add(event: str, name: str, detail: str, identity: str, suppressed: int = 0) -> None:
        row: dict[str, Any] = {"ts": ts, "event": event, "backend": name, "detail": detail}
        if identity and identity != name:
            row["instance_id"] = identity
        if suppressed:
            row["suppressed"] = int(suppressed)
        events.append(row)

    prev_list = [b for b in (prev.values() if isinstance(prev, dict) else (prev or [])) if isinstance(b, dict)]
    prev_by_key: dict[str, dict[str, Any]] = {}
    prev_by_name: dict[str, list[dict[str, Any]]] = {}
    for b in prev_list:
        prev_by_key[backend_identity(b)] = b
        prev_by_name.setdefault(str(b.get("name") or ""), []).append(b)
    matched: set[str] = set()

    def track_health(
        backend: dict[str, Any], name: str, identity: str
    ) -> None:
        """health 事件口径：首见必记、翻转立即记、同值重复抑制 + 计数。"""
        if backend.get("health_ok") is None:
            return
        detail = f"health_ok={backend['health_ok']}"
        last = _last_health_event(prev_events, identity)
        if last is None:
            # 新租约/新槽位首见：直接记一条。否则健康槽位永远没有 health 行
            # （旧口径只在"变化"时记，而且 False 的变化远多于 True）。
            add("health", name, detail, identity)
            return
        last_detail = str(last.get("detail") or "")
        last_ts = int(_number(last.get("ts"), 0))
        pending = isinstance(health_pending, dict)
        suppressed = max(0, _int_or_none(health_pending.get(identity)) or 0) if pending else 0
        elapsed = ts - last_ts
        if last_detail != detail:
            # 翻转：立即记录（不受窗口限制），并把旧状态的未记录次数带出。
            add("health", name, detail, identity, suppressed=suppressed)
            if pending:
                health_pending[identity] = 0
        elif elapsed >= max(0.0, health_rollup_s, health_min_interval_s):
            # 稳定状态到点汇总：一条带计数的行，随后待上报计数清零。
            add("health", name, detail, identity, suppressed=suppressed)
            if pending:
                health_pending[identity] = 0
        elif pending:
            # 窗口内同值重复：不写行，只累计待上报次数（不丢量）。
            health_pending[identity] = suppressed + 1

    for b in cur:
        name = str(b["name"])
        identity = backend_identity(b)
        old = prev_by_key.get(identity)
        matched_key = identity
        if old is None and len(prev_by_name.get(name, [])) == 1:
            # identity 首次出现或变化（例如发布方后来才补 instance_id）：
            # 唯一同名旧行视为同一个 backend，避免误报 onboard/offboard。
            # 同名多行（5 个裸 kaggle）时不能猜，交给 identity/onboard 处理。
            candidate = prev_by_name[name][0]
            candidate_key = backend_identity(candidate)
            if candidate_key not in matched:
                old = candidate
                matched_key = candidate_key
        if old is None:
            add("onboard", name, f"state={b['state']}", identity)
            track_health(b, name, identity)
            continue
        matched.add(matched_key)
        if b["state"] in _TERMINAL_STATES and old["state"] not in _TERMINAL_STATES:
            add("offboard", name, f"state={b['state']}", identity)
        elif old["state"] not in _ACTIVE_STATES and b["state"] in _ACTIVE_STATES:
            add("register", name, f"state={b['state']}", identity)
        old_draining = bool((old.get("lease") or {}).get("role") == "draining") or old["state"] == "draining"
        new_draining = bool((b.get("lease") or {}).get("role") == "draining") or b["state"] == "draining"
        if new_draining and not old_draining:
            add("drain", name, "draining", identity)
        track_health(b, name, identity)
    if isinstance(health_pending, dict):
        # 已离场的 lease/slot 不再保留计数（防止文档无限增长）。
        live = {backend_identity(b) for b in cur}
        for identity in [k for k in health_pending if k not in live]:
            health_pending.pop(identity, None)
    for identity, old in prev_by_key.items():
        if identity not in matched and old["state"] not in _TERMINAL_STATES:
            add("offboard", str(old["name"]), "removed", identity)
    return events


def publish_status(
    provider: str,
    *,
    kind: str,
    backends: Any,
    status_dir: str | Path | None = None,
    preferred: str | Path | None = None,
    events: Any = None,
    now: float | None = None,
    emit_logs: bool = True,
    logger: logging.Logger | None = None,
    on_events: Callable[[list[dict[str, Any]]], None] | None = None,
) -> dict[str, Any]:
    """统一发布：原子写状态 JSON（心跳 + 事件滚动），返回归一化后的文档。

    ``status_dir`` 可为目录或完整 ``.json`` 文件路径。事件由新旧快照差分
    自动生成（onboard/register/drain/offboard/health），``events`` 参数可
    追加发布方显式事件（migrate/error 等）。写走 disk_guard：ENOSPC 重试耗尽
    后降级内存态并返回（不抛），磁盘恢复后由下一次发布自动补写。
    """
    provider_name = str(provider or "").strip().lower()
    if not valid_provider_name(provider_name):
        raise ValueError(f"非法 provider 名：{provider!r}")
    kind_name = str(kind or "leased").strip().lower()
    if kind_name not in PROVIDER_KINDS:
        raise ValueError(f"非法 kind：{kind!r}（仅 {PROVIDER_KINDS}）")
    now_f = time.time() if now is None else float(now)
    ts = int(now_f)
    if status_dir is not None:
        path = _resolve_publish_path(provider_name, status_dir)
    elif preferred is not None:
        path = _resolve_publish_path(provider_name, default_status_dir(preferred))
    else:
        path = status_path_for(provider_name)

    prev_doc = _load_doc(path)
    writer = _writer_for(path)
    if writer.degraded and writer.memory is not None:
        # 降级期间以内存态为准，避免事件差分基于过期文件重复生成。
        prev_doc = normalize_status_doc(writer.memory)
    prev_backends: Any = []
    prev_events: list[dict[str, Any]] = []
    health_pending: dict[str, int] = {}
    if prev_doc is not None and prev_doc["provider"] == provider_name:
        prev_backends = list(prev_doc["backends"])
        prev_events = list(prev_doc["events"])
        health_pending = dict(prev_doc.get("health_suppressed") or {})

    cur_backends = []
    for row in backends or []:
        backend = normalize_backend(row, now=now_f)
        if backend is not None:
            cur_backends.append(backend)

    new_events = _transition_events(
        prev_backends,
        cur_backends,
        ts=ts,
        prev_events=prev_events,
        health_pending=health_pending,
    )
    for row in events or []:
        event = normalize_event(row)
        if event is not None:
            if not event["ts"]:
                event["ts"] = ts
            new_events.append(event)

    doc = {
        "provider": provider_name,
        "kind": kind_name,
        "updated_at": ts,
        "backends": cur_backends,
        "events": (prev_events + new_events)[-MAX_EVENTS:],
    }
    if health_pending:
        doc["health_suppressed"] = {
            key: int(value) for key, value in health_pending.items() if int(value) > 0
        }

    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        # 满盘时建目录也可能失败：交给容错封装降级内存态，不阻断发布。
        pass
    # 容错封装原子写：ENOSPC 时降级内存态（不抛），恢复后自动补写；仍返回 doc 供调用方使用。
    _writer_for(path).write(doc)

    if on_events is not None:
        try:
            on_events(new_events)
        except Exception:  # noqa: BLE001 — 回调失败不影响发布结果
            pass
    elif emit_logs:
        for event in new_events:
            try:
                suppressed = int(_number(event.get("suppressed"), 0))
                msg = str(event.get("detail") or event["event"])
                if suppressed:
                    msg = f"{msg}（此前 {suppressed} 次未记录）"
                emit_log_record(make_log_record(
                    level="INFO" if event["event"] != "error" else "ERROR",
                    provider=provider_name,
                    backend=event["backend"],
                    kind=kind_name,
                    event=event["event"],
                    msg=msg,
                    instance_id=event.get("instance_id"),
                    suppressed=suppressed,
                    ts=event["ts"] or ts,
                ), logger=logger)
            except Exception:  # noqa: BLE001 — 日志失败不影响发布结果
                pass
    return doc


class ProviderStatusPublisher:
    """有状态发布方门面（resident provisioner / 控制器任选其一使用）。

    内部即 :func:`publish_status` 的薄封装：每次 publish 都从磁盘读旧文档
    做差分，因此进程重启后的第一拍不会误报全体 onboard（旧文档仍在），
    文档被删除后重新出现则确认为新一轮 onboard。
    """

    def __init__(
        self,
        provider: str,
        *,
        kind: str,
        status_dir: str | Path | None = None,
        preferred: str | Path | None = None,
        _path_resolver: Callable[[], str | Path | None] | None = None,
    ) -> None:
        provider_name = str(provider or "").strip().lower()
        if not valid_provider_name(provider_name):
            raise ValueError(f"非法 provider 名：{provider!r}")
        if str(kind).lower() not in PROVIDER_KINDS:
            raise ValueError(f"非法 kind：{kind!r}（仅 {PROVIDER_KINDS}）")
        self.provider = provider_name
        self.kind = str(kind).lower()
        self.status_dir = status_dir
        self.preferred = preferred
        self._path_resolver = _path_resolver
        self._lock = threading.Lock()
        self._pending: list[dict[str, Any]] = []

    def _target(self) -> str | Path | None:
        if self._path_resolver is not None:
            return self._path_resolver()
        return self.status_dir

    def publish(self, backends: Any, *, events: Any = None, now: float | None = None) -> dict[str, Any]:
        with self._lock:
            target = self._target()
            merged = list(self._pending) + list(events or [])
            kwargs: dict[str, Any] = {"kind": self.kind, "backends": backends, "events": merged, "now": now}
            if target is not None:
                kwargs["status_dir"] = target
                doc = publish_status(self.provider, preferred=None, **kwargs)
                self._pending = []
                return doc
            doc = publish_status(self.provider, preferred=self.preferred, **kwargs)
            self._pending = []
            return doc

    def record_event(self, event: str, backend: str, detail: str = "", *, ts: float | None = None) -> dict[str, Any]:
        """显式事件入口：先记入待发布队列，随下一次 publish 一并落盘（同时发契约日志）并返回日志行。"""
        record = make_log_record(
            level="ERROR" if event == "error" else "INFO",
            provider=self.provider, backend=backend, kind=self.kind,
            event=event, msg=detail, ts=ts,
        )
        with self._lock:
            self._pending.append({"ts": record["ts"], "event": event, "backend": backend, "detail": detail})
        return record


# —— 发现与聚合（admin 读取侧）——


def discover_status_docs(dirs: Any) -> list[dict[str, Any]]:
    """扫描状态目录（可多个，靠前者优先），返回按 provider 名排序的文档列表。

    非法 JSON / 非契约文档静默跳过；同一 provider 在多个目录出现时仅保留
    第一个目录的版本（显式配置的目录优先于约定目录）。目录不存在按空处理。
    """
    if isinstance(dirs, (str, Path)):
        dirs = [dirs]
    found: dict[str, dict[str, Any]] = {}
    for entry in dirs or []:
        if not entry:
            continue
        base = Path(entry).expanduser()
        try:
            files = sorted(base.glob("*.json"))
        except OSError:
            continue
        for path in files:
            if path.name.startswith("."):
                continue
            doc = _load_doc(path)
            if doc is None or doc["provider"] in found:
                continue
            found[doc["provider"]] = doc
    return [found[name] for name in sorted(found)]


def mark_stale(doc: dict[str, Any], *, now: float | None = None, stale_s: float = STALE_S) -> dict[str, Any]:
    """标注 stale/degraded：updated_at 距今超过阈值（默认 120s）即 degraded。

    不改写后端原始 state（保留发布方最后已知状态），仅附加标注字段。
    """
    now_f = time.time() if now is None else float(now)
    out = dict(doc)
    updated_at = int(_number(doc.get("updated_at"), 0))
    age = int(now_f) - updated_at if updated_at else None
    stale = age is None or age > stale_s
    out["stale"] = stale
    out["age_s"] = age
    out["degraded"] = bool(stale or doc.get("degraded"))
    backends = []
    for backend in doc.get("backends") or []:
        row = dict(backend)
        if stale:
            row["degraded"] = True
        backends.append(row)
    out["backends"] = backends
    return out


def aggregate_status_docs(docs: Any, *, now: float | None = None) -> dict[str, Any]:
    """聚合多 provider 文档：逐个标 stale，事件合并按 ts 升序取最近 50 条。"""
    now_f = time.time() if now is None else float(now)
    providers = [mark_stale(normalize_status_doc(doc, now=now_f) or {}, now=now_f)
                 for doc in docs or []]
    providers = [p for p in providers if p.get("provider")]
    events: list[dict[str, Any]] = []
    for provider in providers:
        for event in provider.get("events") or []:
            row = dict(event)
            row.setdefault("provider", provider["provider"])
            row.setdefault("kind", provider["kind"])
            events.append(row)
    events.sort(key=lambda e: int(_number(e.get("ts"), 0)))
    return {
        "generated_at": int(now_f),
        "providers": providers,
        "events": events[-50:],
    }


# —— legacy 三池兼容映射（一版，退役计划见 reports/plug-admin-ui-20261206.md）——


def backend_from_card(card: Any, *, now: float | None = None) -> dict[str, Any] | None:
    """legacy 租约卡（admin_pools.build_card 输出）→ 冻结契约 backend。"""
    if not isinstance(card, dict):
        return None
    rec = dict(card)
    budget = rec.get("budget") if isinstance(rec.get("budget"), dict) else {}
    if not isinstance(rec.get("balance"), dict) and int(_number(budget.get("limit"), 0)) > 0:
        # starts/deploys 日预算是 balance 的一种呈现：amount=今日剩余次数。
        rec["balance"] = {
            "amount": max(0.0, _number(budget.get("limit"), 0) - _number(budget.get("used"), 0)),
            "currency": "starts",
            "runway_h": None,
        }
    return normalize_backend(rec, now=now)


def doc_from_legacy_snapshot(
    snap: Any, *, provider_name: str | None = None, now: float | None = None
) -> dict[str, Any] | None:
    """legacy 单池快照 → 冻结契约文档（兼容映射专用）。

    ``provider_name`` 允许把 legacy 池名映射到控制器规范名（如 survival 池
    对应 colab 控制器）；缺省沿用快照的 provider 字段。
    survival_log 尾部事件转译为契约 events（词表外事件归为 info，detail
    保留原文事件名）。
    """
    if not isinstance(snap, dict):
        return None
    provider = str(provider_name or snap.get("provider") or "").strip().lower()
    if not valid_provider_name(provider):
        return None
    now_f = time.time() if now is None else float(now)
    backends = []
    for card in snap.get("leases") or []:
        backend = backend_from_card(card, now=now_f)
        if backend is not None:
            backends.append(backend)
    events = []
    for row in snap.get("survival_log") or []:
        if not isinstance(row, dict):
            continue
        raw_event = str(row.get("event") or "")
        events.append({
            "ts": int(_number(row.get("ts"), 0)),
            "event": "health" if raw_event in ("alive", "active", "running") else "info",
            "backend": "",
            "detail": raw_event,
        })
    return {
        "provider": provider,
        "kind": str(snap.get("kind") or "leased").lower(),
        "updated_at": int(_number(snap.get("generated_at"), int(now_f))),
        "backends": backends,
        "events": events,
    }
