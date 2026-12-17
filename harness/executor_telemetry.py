#!/usr/bin/env python3
"""Executor 内存遥测契约（colab lane producer 侧，对齐 bridge `internal/telemetry`）。

Bridge 49d8eff 的执行端 ``/v1/health`` 新增嵌套 ``telemetry`` 对象：

    {backend?, captured_at_ms: int|null, source: measured|synthetic|legacy|
     provider_status|missing, synthetic?: bool,
     mem_total_mb: int|null, mem_avail_mb: int|null,
     load1: number|null, acp_sessions: int|null,
     estimated_mem_mb?: int}

本模块是只读解析/归一化/陈旧判定，不落盘、不联网、不读凭据。语义严格对齐
bridge 侧：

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

import math
import time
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
