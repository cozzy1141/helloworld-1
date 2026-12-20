#!/usr/bin/env python3
"""Executor 内存遥测契约（colab lane producer 侧，对齐 bridge `internal/telemetry`）。

Bridge 49d8eff 的执行端 ``/v1/health`` 新增嵌套 ``telemetry`` 对象：

    {backend?, captured_at_ms: int|null, source: measured|synthetic|legacy|
     provider_status|missing, synthetic?: bool,
     mem_total_mb: int|null, mem_avail_mb: int|null,
     load1: number|null, acp_sessions: int|null,
     estimated_mem_mb?: int}

本模块负责解析/归一化/陈旧判定，并提供 colab 生产端的 JSONL 落盘与 CLI
（缺文件=空态 rc0；standalone 部署自动建 state dir/JSONL）。不联网、不读凭据。
语义严格对齐 bridge 侧：

* 缺失/不可读 = ``null``/省略，绝不伪造 0；显式测到的 0 必须保留（load1=0、
  acp_sessions=0 等）。
* ``source`` 与 ``synthetic`` 分离；估算字段 ``estimated_mem_mb`` 只标记
  synthetic，不得冒充 measured 的原始内存。
* 旧版扁平 ``/v1/health``（顶层 mem_total_mb/mem_avail_mb/load1/sessions）
  退回 legacy；旧执行端用 0 冒充不可读内存，所以 legacy 的非正内存视为缺失；
  没有采集时间戳的旧报文显式标为 stale（``missing_timestamp``）。
* 陈旧判定只在读侧按调用方时钟评估，不把 ``stale=false`` 持久化进快照
  （同一快照随时间推移会变旧，bridge 契约如此）。

Colab provider-status 产出端用 :func:`parse_health_telemetry` 解析探到的
health 文档，用 :func:`evaluate_telemetry` 在读侧给出 ``stale`` /
``stale_reason`` / ``complete`` / ``mem_pct`` 显式视图。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any

SOURCE_MEASURED = "measured"
SOURCE_SYNTHETIC = "synthetic"
SOURCE_LEGACY = "legacy"
SOURCE_PROVIDER_STATUS = "provider_status"
SOURCE_MISSING = "missing"

SOURCES = (
    SOURCE_MEASURED,
    SOURCE_SYNTHETIC,
    SOURCE_LEGACY,
    SOURCE_PROVIDER_STATUS,
    SOURCE_MISSING,
)

#: 读侧新鲜度窗口（秒），与 bridge telemetry.DefaultStaleAfter 一致。
DEFAULT_STALE_AFTER_S = 120.0

#: standalone 部署的 JSONL 存储路径覆盖（默认 <state_dir>/executor-telemetry.jsonl）。
ENV_STORE_PATH = "COLAB_LAB_EXECUTOR_TELEMETRY_PATH"
STORE_FILENAME = "executor-telemetry.jsonl"
RECORD_VERSION = 1

#: 生产端 JSONL 轮转上限（大小/年龄/保留份数，可用 env 或 CLI 覆盖）。
#: 默认 10 MiB × 5 份 + 24h 年龄轮转，把原本无界增长的遥测日志收敛到有界窗口。
ENV_MAX_BYTES = "COLAB_LAB_EXECUTOR_TELEMETRY_MAX_BYTES"
ENV_MAX_BACKUPS = "COLAB_LAB_EXECUTOR_TELEMETRY_MAX_BACKUPS"
ENV_MAX_AGE_S = "COLAB_LAB_EXECUTOR_TELEMETRY_MAX_AGE_S"
DEFAULT_MAX_BYTES = 10 * 1024**2
DEFAULT_MAX_BACKUPS = 5
DEFAULT_MAX_AGE_S = 24 * 60 * 60
_ROTATE_LOCK = threading.RLock()

_SOURCE_ALIASES = {
    "measured": SOURCE_MEASURED,
    "measure": SOURCE_MEASURED,
    "probe": SOURCE_MEASURED,
    "health": SOURCE_MEASURED,
    "synthetic": SOURCE_SYNTHETIC,
    "estimated": SOURCE_SYNTHETIC,
    "estimate": SOURCE_SYNTHETIC,
    "est": SOURCE_SYNTHETIC,
    "est_mb": SOURCE_SYNTHETIC,
    "legacy": SOURCE_LEGACY,
    "old": SOURCE_LEGACY,
    "provider_status": SOURCE_PROVIDER_STATUS,
    "provider": SOURCE_PROVIDER_STATUS,
    "provider-status": SOURCE_PROVIDER_STATUS,
    "missing": SOURCE_MISSING,
    "unavailable": SOURCE_MISSING,
    "unknown": SOURCE_MISSING,
    "empty": SOURCE_MISSING,
    "null": SOURCE_MISSING,
}


def _normalize_source(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return _SOURCE_ALIASES.get(value.strip().lower(), "")


def _number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(out):
        return None
    return out


def _int_value(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    num = _number(value)
    if num is None or not num.is_integer():
        return None
    return int(num)


def _positive_int(value: Any) -> int | None:
    out = _int_value(value)
    if out is None or out <= 0:
        return None
    return out


def _non_negative_int(value: Any) -> int | None:
    out = _int_value(value)
    if out is None or out < 0:
        return None
    return out


def _non_negative_float(value: Any) -> float | None:
    out = _number(value)
    if out is None or out < 0:
        return None
    return out


def _present(value: Any) -> bool:
    """JSON 字段存在且非 null（bridge 指针字段语义）。"""
    return value is not None


def normalize_snapshot(raw: Any) -> dict[str, Any]:
    """把任意快照字典归一到 bridge telemetry.Snapshot 字段形态。

    所有数值字段一律保留 ``None`` 表示缺失/不可读；显式 0 保留为 0。
    非字典输入按 :func:`missing_snapshot` 处理。
    """
    if not isinstance(raw, dict):
        return missing_snapshot("")

    backend = str(raw.get("backend") or "").strip()
    source = _normalize_source(raw.get("source"))

    captured = raw.get("captured_at_ms")
    if captured is None:
        captured = raw.get("telemetry_ts")
    captured_at_ms = _positive_int(captured)

    synthetic = bool(raw.get("synthetic")) if isinstance(raw.get("synthetic"), bool) else False

    mem_total = _non_negative_int(raw.get("mem_total_mb"))
    mem_avail = _non_negative_int(raw.get("mem_avail_mb"))
    load1 = _non_negative_float(raw.get("load1"))

    sessions_raw = raw.get("acp_sessions")
    if sessions_raw is None:
        sessions_raw = raw.get("sessions")
    acp_sessions = _non_negative_int(sessions_raw)

    est_raw = raw.get("estimated_mem_mb")
    if est_raw is None:
        est_raw = raw.get("est_mb")
    estimated = _positive_int(est_raw)
    if estimated is not None:
        synthetic = True

    if synthetic:
        source = SOURCE_SYNTHETIC
    if not source:
        if synthetic or estimated is not None:
            source = SOURCE_SYNTHETIC
        elif (
            mem_total is not None
            or mem_avail is not None
            or load1 is not None
            or acp_sessions is not None
        ):
            source = SOURCE_MEASURED
        else:
            source = SOURCE_MISSING

    out: dict[str, Any] = {
        "backend": backend,
        "captured_at_ms": captured_at_ms,
        "source": source,
        "synthetic": synthetic,
        "mem_total_mb": mem_total,
        "mem_avail_mb": mem_avail,
        "load1": load1,
        "acp_sessions": acp_sessions,
    }
    if estimated is not None:
        out["estimated_mem_mb"] = estimated
    return out


def missing_snapshot(backend: str = "") -> dict[str, Any]:
    """显式缺失观测：source=missing，所有测量字段为 null。"""
    return {
        "backend": str(backend or "").strip(),
        "captured_at_ms": None,
        "source": SOURCE_MISSING,
        "synthetic": False,
        "mem_total_mb": None,
        "mem_avail_mb": None,
        "load1": None,
        "acp_sessions": None,
    }


def parse_health_telemetry(backend: str, health_doc: Any) -> dict[str, Any]:
    """从 ``/v1/health`` JSON 文档解析归一化遥测快照。

    优先读嵌套 ``telemetry`` 对象（新执行端，含 captured_at_ms/source）；
    没有嵌套对象时退回顶层 legacy 字段，标记 legacy/synthetic 且不伪造测量值。
    """
    backend = str(backend or "").strip()
    if not isinstance(health_doc, dict):
        return missing_snapshot(backend)

    nested = health_doc.get("telemetry")
    if isinstance(nested, dict):
        snap = normalize_snapshot(nested)
        name = backend or str(health_doc.get("name") or "").strip()
        if name:
            snap["backend"] = name
        return snap

    # 嵌套字段存在但形态损坏（null 以外的非对象值）：按缺失处理，不猜。
    if "telemetry" in health_doc and nested is not None:
        return missing_snapshot(backend)

    name = backend or str(health_doc.get("name") or "").strip()

    def legacy_mem(key: str) -> int | None:
        if key not in health_doc or health_doc.get(key) is None:
            return None
        value = _int_value(health_doc.get(key))
        # 旧执行端用 0 表示不可读内存；legacy 非正值一律按缺失（新嵌套
        # telemetry 字段走 normalize_snapshot，保留显式 0）。
        if value is None or value <= 0:
            return None
        return value

    legacy_total = legacy_mem("mem_total_mb")
    legacy_avail = legacy_mem("mem_avail_mb")

    captured_at_ms = _positive_int(health_doc.get("telemetry_ts"))
    sessions_raw = health_doc.get("acp_sessions")
    if sessions_raw is None:
        sessions_raw = health_doc.get("sessions")
    acp_sessions = _non_negative_int(sessions_raw)
    load1 = _non_negative_float(health_doc.get("load1"))
    synthetic_raw = health_doc.get("synthetic")
    synthetic = synthetic_raw if isinstance(synthetic_raw, bool) else False
    est_raw = health_doc.get("est_mb")
    estimated = _positive_int(est_raw)

    source = SOURCE_LEGACY
    # 顶层 mem_pct 不是原始内存：只有在没有原始内存字段时才作为 synthetic
    # 估算携带（与 bridge ParseHealthJSON 一致）。
    mem_pct_present = "mem_pct" in health_doc and health_doc.get("mem_pct") is not None
    if legacy_total is None and legacy_avail is None and mem_pct_present:
        source = SOURCE_SYNTHETIC
        synthetic = True

    snap = normalize_snapshot({
        "backend": name,
        "captured_at_ms": captured_at_ms,
        "source": source,
        "synthetic": synthetic,
        "mem_total_mb": legacy_total,
        "mem_avail_mb": legacy_avail,
        "load1": load1,
        "acp_sessions": acp_sessions,
        "estimated_mem_mb": estimated,
    })

    # 未带显式时间戳/来源契约的顶层字段不得升级为 measured/fresh。
    if snap["source"] == SOURCE_MEASURED:
        snap["source"] = SOURCE_LEGACY
    if (
        snap["mem_total_mb"] is None
        and snap["mem_avail_mb"] is None
        and snap["load1"] is None
        and snap["acp_sessions"] is None
        and snap.get("estimated_mem_mb") is None
    ):
        snap["source"] = SOURCE_MISSING
    if name:
        snap["backend"] = name
    return snap


def derive_mem_pct(snapshot: Any) -> float | None:
    """由原始 total/avail MB 计算内存占用百分比；任一缺失/总量非正 → None。"""
    snap = normalize_snapshot(snapshot) if isinstance(snapshot, dict) else snapshot
    if not isinstance(snap, dict):
        return None
    total = snap.get("mem_total_mb")
    avail = snap.get("mem_avail_mb")
    if total is None or avail is None or total <= 0:
        return None
    used = max(0, total - avail)
    pct = used * 100.0 / total
    if pct < 0:
        pct = 0.0
    elif pct > 100:
        pct = 100.0
    return round(pct, 2)


def evaluate_telemetry(
    snapshot: Any,
    *,
    now: float | None = None,
    stale_after_s: float = DEFAULT_STALE_AFTER_S,
) -> dict[str, Any]:
    """读侧陈旧判定：返回带 stale/stale_reason/age_s/complete/mem_pct 的视图。

    ``snapshot`` 可带 ``stale`` 等持久化残留字段，这里忽略并重新按 ``now``
    计算（陈旧状态不持久化）。缺失时间戳显式 ``missing_timestamp``，完全
    缺失快照显式 ``missing``，超过窗口显式 ``age_exceeded``。
    """
    snap = normalize_snapshot(snapshot)
    now_f = time.time() if now is None else float(now)
    if stale_after_s is None or stale_after_s <= 0:
        stale_after_s = DEFAULT_STALE_AFTER_S

    view: dict[str, Any] = dict(snap)
    view["mem_pct"] = derive_mem_pct(snap)
    view["age_s"] = None
    view["stale"] = False
    view["stale_reason"] = ""
    view["complete"] = bool(
        snap["source"] == SOURCE_MEASURED
        and not snap.get("synthetic")
        and snap.get("captured_at_ms") is not None
        and snap.get("mem_total_mb") is not None
        and snap.get("mem_avail_mb") is not None
        and snap.get("load1") is not None
        and snap.get("acp_sessions") is not None
    )

    if snap["source"] == SOURCE_MISSING:
        view["stale"] = True
        view["stale_reason"] = "missing"
        return view
    captured = snap.get("captured_at_ms")
    if captured is None:
        view["stale"] = True
        view["stale_reason"] = "missing_timestamp"
        return view
    age = max(0.0, now_f - (int(captured) / 1000.0))
    view["age_s"] = int(age)
    if age > float(stale_after_s):
        view["stale"] = True
        view["stale_reason"] = "age_exceeded"
    return view

# —— 生产端扩展：溢出事件 / 租约生命周期 / 存活时长 / JSONL 存储 ——

#: 健康快照里显式表示“因内存/负载拒掉新 admit”的键（与 rotation_controller
#: 的口径一致：泛化 rejected 归 load，显式内存键/原因归 memory）。
_OVERFLOW_MEMORY_KEYS = (
    "mem_rejected",
    "memory_rejected",
    "admit_rejected",
    "memory_admit_rejected",
    "out_of_memory",
    "oom",
)
_OVERFLOW_LOAD_KEYS = (
    "rejected",
    "load_rejected",
    "overloaded",
    "at_capacity",
)
_OVERFLOW_MEMORY_REASON_KEYS = (
    "reject_reason",
    "admit_reject_reason",
    "admit_rejected_reason",
    "admit_reason",
    "reason",
)
_MEMORY_REASON_WORDS = (
    "memory",
    "out of memory",
    "oom",
    "mem_limit",
    "mem-limit",
    "内存",
)
_LEASE_ACTIVE_STATES = frozenset({"active", "starting", "warm", "running", "queued"})


def _truthy(value: Any) -> bool:
    if value is True:
        return True
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return False


def _reason_says_memory(value: Any) -> bool:
    text = str(value or "").strip().lower()
    if not text:
        return False
    return any(word in text for word in _MEMORY_REASON_WORDS)


def detect_overflow(health_doc: Any) -> dict[str, Any]:
    """从执行端健康快照识别 admit 溢出（内存/负载拒接）信号。

    返回 ``{active, kind, reason, detail}``；缺失/未拒接 = active False（空态，
    不伪造事件）。只认显式证据：显式内存/负载布尔键、嵌套 admit 结构或
    reason 字段提到内存；泛化 rejected 归 load。
    """
    empty = {"active": False, "kind": "", "reason": "", "detail": ""}
    if not isinstance(health_doc, dict):
        return empty
    admit = health_doc.get("admit") if isinstance(health_doc.get("admit"), dict) else {}
    sources = (health_doc, admit)
    for src in sources:
        for key in _OVERFLOW_MEMORY_KEYS:
            if _truthy(src.get(key)):
                return {
                    "active": True,
                    "kind": "memory",
                    "reason": key,
                    "detail": f"admission rejected: memory ({key})",
                }
    for key in _OVERFLOW_MEMORY_REASON_KEYS:
        for src in sources:
            if _reason_says_memory(src.get(key)):
                reason = str(src.get(key) or "").strip()[:200]
                return {
                    "active": True,
                    "kind": "memory",
                    "reason": key,
                    "detail": f"admission rejected: memory ({reason})",
                }
    # 嵌套 admit 显式 ok=false 且原因说内存（与 rotation_controller 同口径）。
    if admit.get("ok") is False and _reason_says_memory(admit.get("reason")):
        return {
            "active": True,
            "kind": "memory",
            "reason": "admit_ok_false",
            "detail": "admission rejected: memory (admit.ok=false)",
        }
    for key in _OVERFLOW_LOAD_KEYS:
        for src in sources:
            if _truthy(src.get(key)):
                return {
                    "active": True,
                    "kind": "load",
                    "reason": key,
                    "detail": f"admission rejected: load ({key})",
                }
    # 有显式 sessions/max 且 active >= max 时，视为容量拒接（load overflow）。
    sessions = health_doc.get("sessions")
    if isinstance(sessions, dict):
        active_n = _non_negative_int(sessions.get("active"))
        max_n = _positive_int(sessions.get("max"))
        if active_n is not None and max_n is not None and active_n >= max_n:
            return {
                "active": True,
                "kind": "load",
                "reason": "sessions_at_capacity",
                "detail": f"admission rejected: at_capacity ({active_n}/{max_n})",
            }
    return empty


def lease_lifecycle(raw: Any, *, now: float | None = None) -> dict[str, Any]:
    """租约启用/回收时间、原因、存活时长（旧记录缺字段不伪造 0/假时长）。

    ``alive_s``：已回收 -> reclaimed_at - activated_at；仍在运行 -> now -
    activated_at；未激活/旧记录无激活时间 -> None。字段与 admin_pools 卡片
    同口径，整数秒对齐 bridge schema。
    """
    row = raw if isinstance(raw, dict) else {}
    now_f = time.time() if now is None else float(now)
    activated_raw = (
        row.get("activated_at")
        or row.get("started_at")
        or row.get("started")
        or 0
    )
    activated_at = _non_negative_int(activated_raw) or 0
    reclaimed_at = _non_negative_int(row.get("reclaimed_at")) or 0
    reclaim_reason = str(
        row.get("reclaim_reason") or row.get("lost_reason") or ""
    ).strip()[:200]
    status = str(row.get("status") or row.get("state") or "").strip().lower()
    alive_s: int | None = None
    if activated_at > 0:
        if reclaimed_at > 0:
            alive_s = max(0, reclaimed_at - activated_at)
        elif status in _LEASE_ACTIVE_STATES:
            alive_s = max(0, int(now_f) - activated_at)
    return {
        "activated_at": activated_at,
        "reclaimed_at": reclaimed_at,
        "reclaim_reason": reclaim_reason,
        "alive_s": alive_s,
    }


def default_store_path() -> Path:
    """standalone 遥测 JSONL 默认落点：env 覆盖 > config.state_dir()。"""
    override = os.environ.get(ENV_STORE_PATH, "").strip()
    if override:
        return Path(override).expanduser()
    try:
        import config

        return Path(config.state_dir()).expanduser() / STORE_FILENAME
    except Exception:  # noqa: BLE001 — 无 config 时退回约定 state dir
        return Path.home() / ".local" / "state" / "colab-lab" / STORE_FILENAME


def build_record(
    backend: str,
    snapshot: Any,
    *,
    observed_at: float | int | None = None,
    lease: Any = None,
    overflow: Any = None,
) -> dict[str, Any]:
    """构造一条完整 telemetry 记录（core 字段对齐 bridge schemaV5/V6）。

    core 字段全部保留 nullable 语义（缺失 null，显式 0 保留）；``source``
    只用 bridge CHECK 词表；``synthetic`` 以 bool 写入（校验/落库按 0/1）。
    ``lease``（启用/回收时间与原因/存活时长）与 ``overflow``（溢出状态）
    是向后兼容扩展，bridge SQLite telemetry 表只取 core 列。
    """
    snap = normalize_snapshot(snapshot)
    name = str(backend or "").strip() or str(snap.get("backend") or "")
    now_f = time.time() if observed_at is None else float(observed_at)
    observed_at_ms = max(1, int(now_f * 1000))
    rec: dict[str, Any] = {
        "version": RECORD_VERSION,
        "backend": name,
        "observed_at_ms": observed_at_ms,
        "captured_at_ms": snap.get("captured_at_ms"),
        "source": snap.get("source") or SOURCE_MISSING,
        "synthetic": bool(snap.get("synthetic")),
        "mem_total_mb": snap.get("mem_total_mb"),
        "mem_avail_mb": snap.get("mem_avail_mb"),
        "load1": snap.get("load1"),
        "acp_sessions": snap.get("acp_sessions"),
    }
    if snap.get("estimated_mem_mb") is not None:
        rec["estimated_mem_mb"] = snap["estimated_mem_mb"]
    if isinstance(lease, dict):
        rec["lease"] = {
            "activated_at": _non_negative_int(lease.get("activated_at")) or 0,
            "reclaimed_at": _non_negative_int(lease.get("reclaimed_at")) or 0,
            "reclaim_reason": str(lease.get("reclaim_reason") or "")[:200],
            "alive_s": _non_negative_int(lease.get("alive_s")),
        }
    if isinstance(overflow, dict):
        out_o: dict[str, Any] = {
            "active": bool(overflow.get("active")),
        }
        if overflow.get("kind"):
            out_o["kind"] = str(overflow.get("kind"))
        if overflow.get("reason"):
            out_o["reason"] = str(overflow.get("reason"))[:120]
        if overflow.get("detail"):
            out_o["detail"] = str(overflow.get("detail"))[:300]
        if overflow.get("since") is not None:
            out_o["since"] = _non_negative_int(overflow.get("since"))
        if overflow.get("count") is not None:
            out_o["count"] = _non_negative_int(overflow.get("count"))
        rec["overflow"] = out_o
    return rec


def validate_record(record: Any) -> list[str]:
    """按 bridge schemaV5/V6 ``executor_telemetry_*`` 约束校验一条记录。

    返回错误列表；空列表 = 通过。只校验落库 core 字段与枚举/nullable 语义。
    """
    errors: list[str] = []
    if not isinstance(record, dict):
        return ["record must be an object"]
    backend = str(record.get("backend") or "").strip()
    if not backend:
        errors.append("backend required")
    observed = record.get("observed_at_ms")
    if not isinstance(observed, int) or isinstance(observed, bool) or observed <= 0:
        errors.append("observed_at_ms must be positive int")
    captured = record.get("captured_at_ms")
    if captured is not None and (
        not isinstance(captured, int) or isinstance(captured, bool) or captured <= 0
    ):
        errors.append("captured_at_ms must be null or positive int")
    source = record.get("source")
    if source not in SOURCES:
        errors.append(f"source must be one of {SOURCES}")
    synthetic = record.get("synthetic")
    if not isinstance(synthetic, bool):
        errors.append("synthetic must be bool")
    for key in ("mem_total_mb", "mem_avail_mb", "acp_sessions"):
        val = record.get(key)
        if val is not None and (
            not isinstance(val, int) or isinstance(val, bool) or val < 0
        ):
            errors.append(f"{key} must be null or non-negative int")
    load1 = record.get("load1")
    if load1 is not None:
        if (
            isinstance(load1, bool)
            or not isinstance(load1, (int, float))
            or not math.isfinite(float(load1))
            or float(load1) < 0
        ):
            errors.append("load1 must be null or non-negative finite number")
    est = record.get("estimated_mem_mb")
    if est is not None and (
        not isinstance(est, int) or isinstance(est, bool) or est <= 0
    ):
        errors.append("estimated_mem_mb must be null/omitted or positive int")
    return errors


def _env_int(name: str, default: int, *, min_value: int = 0) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return value if value >= min_value else default


def max_store_bytes(override: int | None = None) -> int:
    """单文件字节上限：显式参数 > env > 默认（>=1，非法值回退默认）。"""
    if override is not None:
        try:
            value = int(override)
        except (TypeError, ValueError):
            return DEFAULT_MAX_BYTES
        return value if value > 0 else DEFAULT_MAX_BYTES
    return _env_int(ENV_MAX_BYTES, DEFAULT_MAX_BYTES, min_value=1)


def max_store_backups(override: int | None = None) -> int:
    """轮转保留份数：显式参数 > env > 默认（允许 0=不保留备份）。"""
    if override is not None:
        try:
            value = int(override)
        except (TypeError, ValueError):
            return DEFAULT_MAX_BACKUPS
        return value if value >= 0 else DEFAULT_MAX_BACKUPS
    return _env_int(ENV_MAX_BACKUPS, DEFAULT_MAX_BACKUPS, min_value=0)


def max_store_age_s(override: float | None = None) -> float:
    """单文件最长年龄（秒）：显式参数 > env > 默认（0 关闭年龄轮转）。"""
    if override is not None:
        try:
            value = float(override)
        except (TypeError, ValueError):
            return float(DEFAULT_MAX_AGE_S)
        if not math.isfinite(value) or value < 0:
            return float(DEFAULT_MAX_AGE_S)
        return value
    raw = os.environ.get(ENV_MAX_AGE_S, "").strip()
    if not raw:
        return float(DEFAULT_MAX_AGE_S)
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return float(DEFAULT_MAX_AGE_S)
    if not math.isfinite(value) or value < 0:
        return float(DEFAULT_MAX_AGE_S)
    return value


def _backup_path(target: Path, index: int) -> Path:
    return target.with_name(f"{target.name}.{index}")


def _list_backup_paths(target: Path) -> list[Path]:
    """返回现存轮转备份，按索引从旧到新（.N … .1）。"""
    prefix = target.name + "."
    found: list[tuple[int, Path]] = []
    try:
        entries = list(target.parent.iterdir())
    except OSError:
        return []
    for entry in entries:
        if not entry.name.startswith(prefix):
            continue
        suffix = entry.name[len(prefix):]
        if not suffix.isdigit():
            continue
        index = int(suffix)
        if index >= 1 and entry.is_file():
            found.append((index, entry))
    found.sort(key=lambda pair: pair[0], reverse=True)
    return [path for _, path in found]


def _first_record_ts(target: Path) -> float | None:
    """读当前文件首条有效记录的时间戳（秒）；缺失/损坏返回 None。"""
    try:
        with open(target, "r", encoding="utf-8") as fh:
            for _ in range(5):
                line = fh.readline(65536).strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except (ValueError, TypeError):
                    return None
                if isinstance(obj, dict):
                    observed = obj.get("observed_at_ms")
                    if (
                        isinstance(observed, (int, float))
                        and not isinstance(observed, bool)
                        and observed > 0
                    ):
                        return float(observed) / 1000.0
                    ts = obj.get("ts")
                    if (
                        isinstance(ts, (int, float))
                        and not isinstance(ts, bool)
                        and ts > 0
                    ):
                        return float(ts)
                return None
    except OSError:
        return None
    return None


def _store_age_s(target: Path, mtime: float, now: float) -> float:
    # 连续追加会刷新 mtime，因此年龄取 mtime 与首条记录时间中较早者。
    ref = float(mtime)
    first_ts = _first_record_ts(target)
    if first_ts is not None:
        ref = min(ref, first_ts)
    return max(0.0, float(now) - ref)


def _rotate_store_locked(target: Path, max_backups: int) -> None:
    """调用方持锁：原子 rename 轮转并裁剪超限备份。"""
    if max_backups <= 0:
        for backup in _list_backup_paths(target):
            try:
                backup.unlink()
            except OSError:
                pass
        try:
            target.unlink()
        except FileNotFoundError:
            pass
        return
    # 先裁剪旧配置遗留的超份备份，再降序移位；os.replace 同目录 rename
    # 原子覆盖，不产生半截文件。
    for backup in _list_backup_paths(target):
        try:
            index = int(backup.name.rsplit(".", 1)[1])
        except (IndexError, ValueError):
            continue
        if index > max_backups:
            try:
                backup.unlink()
            except OSError:
                pass
    for index in range(max_backups - 1, 0, -1):
        src = _backup_path(target, index)
        if src.exists():
            os.replace(src, _backup_path(target, index + 1))
    os.replace(target, _backup_path(target, 1))


def append_record(
    record: Any,
    path: str | Path | None = None,
    *,
    max_bytes: int | None = None,
    max_backups: int | None = None,
    max_age_s: float | None = None,
    now: float | None = None,
) -> Path:
    """追加一条记录到 JSONL（自动建 state dir / 文件），返回实际落点。

    写入前按大小/年龄检查并在需要时原子轮转；旧文件按 ``.1`` … ``.N``
    保留 ``max_backups`` 份。轮转参数优先显式参数，其次 env，最后默认。
    """
    errs = validate_record(record)
    if errs:
        raise ValueError("invalid telemetry record: " + "; ".join(errs))
    target = Path(path).expanduser() if path else default_store_path()
    line = json.dumps(record, ensure_ascii=False, sort_keys=True, allow_nan=False) + "\n"
    payload = line.encode("utf-8")
    limit_bytes = max_store_bytes(max_bytes)
    backups = max_store_backups(max_backups)
    max_age = max_store_age_s(max_age_s)
    now_f = time.time() if now is None else float(now)
    with _ROTATE_LOCK:
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            stat = target.stat()
        except OSError:
            stat = None
        if stat is not None and stat.st_size > 0:
            should_rotate = False
            if limit_bytes > 0 and stat.st_size + len(payload) > limit_bytes:
                should_rotate = True
            if max_age > 0 and _store_age_s(target, stat.st_mtime, now_f) >= max_age:
                should_rotate = True
            if should_rotate:
                _rotate_store_locked(target, backups)
        with open(target, "a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
    return target


def append_records(
    records: Any,
    path: str | Path | None = None,
    *,
    max_bytes: int | None = None,
    max_backups: int | None = None,
    max_age_s: float | None = None,
    now: float | None = None,
) -> Path:
    """批量追加（空列表也确保路径解析但不创建文件，缺文件仍为空态）。"""
    target = Path(path).expanduser() if path else default_store_path()
    rows = list(records or [])
    if not rows:
        return target
    for row in rows:
        append_record(
            row,
            target,
            max_bytes=max_bytes,
            max_backups=max_backups,
            max_age_s=max_age_s,
            now=now,
        )
    return target


def load_records(path: str | Path | None = None) -> list[dict[str, Any]]:
    """读取 JSONL；缺文件/坏行=空态/跳过，不报错。

    消费端兼容轮转：按旧->新顺序读取 ``.N … .1`` 备份与当前文件，保留最近
    窗口且不因轮转丢记录。
    """
    target = Path(path).expanduser() if path else default_store_path()
    candidates = _list_backup_paths(target) + [target]
    out: list[dict[str, Any]] = []
    for candidate in candidates:
        try:
            raw = candidate.read_text(encoding="utf-8")
        except OSError:
            continue
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except (ValueError, TypeError):
                continue
            if isinstance(obj, dict):
                out.append(obj)
    return out


def empty_state(path: str | Path | None = None) -> dict[str, Any]:
    target = Path(path).expanduser() if path else default_store_path()
    return {"path": str(target), "count": 0, "empty": True, "records": []}


def _emit_from_inputs(
    backend: str,
    health_doc: Any,
    *,
    now: float,
    lease_doc: Any,
    store_path: str | Path | None,
    write: bool,
    max_bytes: int | None = None,
    max_backups: int | None = None,
    max_age_s: float | None = None,
) -> dict[str, Any]:
    snap = parse_health_telemetry(backend, health_doc)
    lease = lease_lifecycle(lease_doc, now=now)
    overflow = detect_overflow(health_doc)
    record = build_record(
        backend,
        snap,
        observed_at=now,
        lease=lease,
        overflow=overflow,
    )
    target = Path(store_path).expanduser() if store_path else default_store_path()
    if write:
        append_record(
            record,
            target,
            max_bytes=max_bytes,
            max_backups=max_backups,
            max_age_s=max_age_s,
            now=now,
        )
    return record


def _parse_lease_arg(lease_json: str | None, lease_file: str | None) -> dict[str, Any] | None:
    if lease_json:
        try:
            obj = json.loads(lease_json)
            return obj if isinstance(obj, dict) else None
        except ValueError:
            return None
    if lease_file:
        try:
            obj = json.loads(Path(lease_file).expanduser().read_text(encoding="utf-8"))
            return obj if isinstance(obj, dict) else None
        except (OSError, ValueError):
            return None
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="colab executor telemetry producer (JSONL store + schema validation)"
    )
    parser.add_argument("--store-path", "--path", dest="store_path", default=None,
                        help="JSONL store path (default env COLAB_LAB_EXECUTOR_TELEMETRY_PATH or state dir)")
    parser.add_argument("--max-bytes", type=int, default=None,
                        help=f"rotation size limit in bytes (default env {ENV_MAX_BYTES} or {DEFAULT_MAX_BYTES})")
    parser.add_argument("--max-backups", type=int, default=None,
                        help=f"rotation retention count (default env {ENV_MAX_BACKUPS} or {DEFAULT_MAX_BACKUPS})")
    parser.add_argument("--max-age-s", type=float, default=None,
                        help=f"rotation max age seconds (default env {ENV_MAX_AGE_S} or {DEFAULT_MAX_AGE_S})")
    sub = parser.add_subparsers(dest="command")
    emit_p = sub.add_parser("emit", help="emit one telemetry record from a health JSON doc")
    emit_p.add_argument("--backend", default="colab")
    emit_p.add_argument("--health-file", default=None, help="health JSON file; missing file -> missing snapshot")
    emit_p.add_argument("--now", type=float, default=None)
    emit_p.add_argument("--lease-json", default=None)
    emit_p.add_argument("--lease-file", default=None)
    emit_p.add_argument("--no-write", action="store_true")
    list_p = sub.add_parser("show", help="show stored records; missing file -> empty state rc0")
    list_p.add_argument("--validate", action="store_true")
    sub.add_parser("validate", help="validate records in store; missing file -> empty state rc0")
    args = parser.parse_args(argv)

    command = args.command or "show"
    now = time.time() if getattr(args, "now", None) is None else float(args.now)
    if command == "emit":
        health_doc: Any = None
        if args.health_file:
            try:
                health_doc = json.loads(
                    Path(args.health_file).expanduser().read_text(encoding="utf-8")
                )
            except (OSError, ValueError):
                health_doc = None
        elif not sys.stdin.isatty():
            try:
                raw = sys.stdin.read().strip()
                health_doc = json.loads(raw) if raw else None
            except (OSError, ValueError):
                health_doc = None
        lease_doc = _parse_lease_arg(args.lease_json, args.lease_file)
        record = _emit_from_inputs(
            str(args.backend or "colab"),
            health_doc,
            now=now,
            lease_doc=lease_doc,
            store_path=args.store_path,
            write=not args.no_write,
            max_bytes=args.max_bytes,
            max_backups=args.max_backups,
            max_age_s=args.max_age_s,
        )
        print(json.dumps(record, ensure_ascii=False, sort_keys=True))
        return 0

    target = Path(args.store_path).expanduser() if args.store_path else default_store_path()
    if not target.is_file() and not _list_backup_paths(target):
        state = empty_state(target)
        if command == "validate" or getattr(args, "validate", False):
            state["valid"] = True
            state["failures"] = []
        print(json.dumps(state, ensure_ascii=False, sort_keys=True))
        return 0
    records = load_records(target)
    if command == "validate" or getattr(args, "validate", False):
        failures = [
            {"index": i, "errors": validate_record(row)}
            for i, row in enumerate(records)
            if validate_record(row)
        ]
        out = {
            "path": str(target),
            "count": len(records),
            "empty": not records,
            "valid": not failures,
            "failures": failures,
        }
        print(json.dumps(out, ensure_ascii=False, sort_keys=True))
        return 0 if not failures else 1
    out = {
        "path": str(target),
        "count": len(records),
        "empty": not records,
        "records": records,
    }
    print(json.dumps(out, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
