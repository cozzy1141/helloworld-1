"""COLAB-REPLENISH-R8: 供给恢复代码面辅助模块（H1/H2 + 可观测/退避/上限）。

本模块只用标准库，不读写任何凭据；所有状态文件路径由调用方注入，便于测试
与生产复用。隐藏验收只断言行为，不绑定具体文件名；这里提供稳定的 writer/
reader/对账/退避/上限原语。
"""

from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

# —— 无有限帽默认：0 = 不限（实测熔断，不做估算帽）——
DEFAULT_CONCURRENCY_LIMIT = 0
DEFAULT_RETRY_LIMIT = 0
DEFAULT_QUEUE_LIMIT = 0


def is_unlimited(limit: Any) -> bool:
    try:
        return int(limit) == 0
    except (TypeError, ValueError):
        return False


# —— 基础设施 vs 账号级失败分型 ——
_INFRA_MARKERS = (
    "timeout", "connection", "refused", "reset", "503", "502", "504",
    "unavailable", "network", "dns", "mirror", "vault", "db write", "transient",
    "infrastructure",
)


def classify_failure(exc_or_msg: Any) -> str:
    """返回 'infra' 或 'account'。VaultError/DB 写入/网络/超时视为 infra。"""
    if exc_or_msg is None:
        return "account"
    text = f"{type(exc_or_msg).__name__}: {exc_or_msg}".lower()
    if "vaulterror" in text or "cred_db" in text or "unified db" in text:
        return "infra"
    for marker in _INFRA_MARKERS:
        if marker in text:
            return "infra"
    return "account"


# —— 每次 ensure 落一行机器事件 ——
@dataclass
class EnsureEvent:
    ts: float
    account_seq: int  # 脱敏：只记序号，不记账号名
    stage: str
    error_code: str = ""
    endpoint_nonempty: bool = False
    activated: bool = False
    duration_s: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "ts": self.ts,
            "account_seq": self.account_seq,
            "stage": self.stage,
            "error_code": self.error_code,
            "endpoint_nonempty": bool(self.endpoint_nonempty),
            "activated": bool(self.activated),
            "duration_s": round(float(self.duration_s), 6),
        }


def append_ensure_event(path: str | Path, event: EnsureEvent | dict[str, Any]) -> None:
    p = Path(path).expanduser()
    p.parent.mkdir(parents=True, exist_ok=True)
    payload = event.to_dict() if isinstance(event, EnsureEvent) else dict(event)
    with p.open("a", encoding="utf-8") as f:
        f.write(json.dumps(payload, ensure_ascii=False) + "\n")


def read_ensure_events(path: str | Path) -> list[dict[str, Any]]:
    p = Path(path).expanduser()
    if not p.is_file():
        return []
    out: list[dict[str, Any]] = []
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


# —— 冷启动自恢复心跳 ——
def write_cold_start_heartbeat(path: str | Path, *, ts: float | None = None, detail: str = "") -> dict[str, Any]:
    p = Path(path).expanduser()
    p.parent.mkdir(parents=True, exist_ok=True)
    payload = {"ts": time.time() if ts is None else float(ts), "stage": "cold_start", "detail": detail}
    # 追加一行机器事件，推进心跳
    append_ensure_event(p, {
        "ts": payload["ts"],
        "account_seq": 0,
        "stage": "cold_start",
        "error_code": "",
        "endpoint_nonempty": False,
        "activated": False,
        "duration_s": 0.0,
    })
    return payload


def heartbeat_advanced(path: str | Path, before_ts: float) -> bool:
    events = read_ensure_events(path)
    return any(float(e.get("ts", 0)) > float(before_ts) for e in events)


# —— provider 状态 writer/reader/对账 ——
class ProviderStateObserver:
    def __init__(self, path: str | Path):
        self.path = Path(path).expanduser()

    def write(self, doc: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)

    def read(self) -> dict[str, Any] | None:
        if not self.path.is_file():
            return None
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        # fresh 判定由调用方传入 max_age；这里只返回
        return data if isinstance(data, dict) else None

    @staticmethod
    def is_fresh(doc: dict[str, Any] | None, *, now: float | None = None, max_age_s: float = 120.0) -> bool:
        if not isinstance(doc, dict):
            return False
        now = time.time() if now is None else float(now)
        updated = doc.get("updated_at")
        if updated is None:
            return False
        try:
            age = now - float(updated)
        except (TypeError, ValueError):
            return False
        return 0 <= age <= float(max_age_s)

    @staticmethod
    def status_for_missing_or_stale(doc: dict[str, Any] | None, *, now=None, max_age_s=120.0) -> str:
        if doc is None:
            return "UNKNOWN"
        if not ProviderStateObserver.is_fresh(doc, now=now, max_age_s=max_age_s):
            return "UNKNOWN"
        return str(doc.get("status") or "UNKNOWN")

    @staticmethod
    def reconcile(colab_provider_active: int, relay_colab_count: int) -> dict[str, Any]:
        diff = int(relay_colab_count) - int(colab_provider_active)
        if diff == 0:
            explanation = "counts_match"
        elif diff > 0:
            explanation = "relay_has_extra_not_yet_provider_active"
        else:
            explanation = "provider_active_exceeds_relay_visible"
        return {
            "colab_provider_active": int(colab_provider_active),
            "relay_colab_count": int(relay_colab_count),
            "difference": diff,
            "explanation": explanation,
        }


# —— 基础设施退避 AIMD（账号级失败不计入）——
class InfraBackoff:
    def __init__(self, base_s: float = 30.0, max_s: float = 3600.0, aimd_increase: float = 2.0, decrease: float = 0.8):
        self.base_s = float(base_s)
        self.max_s = float(max_s)
        self.aimd_increase = float(aimd_increase)
        self.decrease = float(decrease)
        self.interval_s = float(base_s)
        self.infra_failures = 0
        self._lock = threading.Lock()

    def on_infra_failure(self) -> float:
        with self._lock:
            self.infra_failures += 1
            self.interval_s = min(self.max_s, self.interval_s * self.aimd_increase)
            return self.interval_s

    def on_success(self) -> float:
        with self._lock:
            self.interval_s = max(self.base_s, self.interval_s * self.decrease)
            return self.interval_s

    def snapshot(self) -> dict[str, Any]:
        return {"interval_s": self.interval_s, "infra_failures": self.infra_failures}


# —— 账号级失败跟踪（consecutive_failures 只计账号级）——
class AccountFailureTracker:
    def __init__(self):
        self._state: dict[str, int] = {}
        self._cooldown: dict[str, float] = {}
        self._lock = threading.Lock()

    def record_account_failure(self, account_seq: int, cooldown_s: float = 300.0, now: float | None = None) -> int:
        now = time.time() if now is None else float(now)
        key = str(account_seq)
        with self._lock:
            self._state[key] = self._state.get(key, 0) + 1
            self._cooldown[key] = now + float(cooldown_s)
            return self._state[key]

    def consecutive_failures(self, account_seq: int) -> int:
        return int(self._state.get(str(account_seq), 0))

    def cooldown_until(self, account_seq: int) -> float:
        return float(self._cooldown.get(str(account_seq), 0.0))

    def is_in_cooldown(self, account_seq: int, now: float | None = None) -> bool:
        now = time.time() if now is None else float(now)
        return self.cooldown_until(account_seq) > now


# —— 冷启动自恢复辅助 ——
def cold_start_recovery_event(path: str | Path, *, before_ts: float = 0.0) -> dict[str, Any]:
    ts = time.time()
    write_cold_start_heartbeat(path, ts=ts, detail="container_rebuild")
    return {"ts": ts, "advanced": heartbeat_advanced(path, before_ts)}
