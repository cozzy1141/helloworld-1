#!/usr/bin/env python3
"""Colab 租约健康摘要：一行 JSON。

用法：
    python3 harness/lease_health.py [state-file]

state-file 默认 ~/.config/bridge/colab-lease.json（与 admin 的
--lease-state-file 一致）。取 updated 最大的那条租约（与 bridge
LeaseFor“取最新的一条”一致）。没有租约时输出 {"status": "none"}；
state 带 ``gitcred_capability`` 告警块时会同时输出该块。

输出字段：lease_id / status / remaining_s / degraded / probe_failures /
last_probe_at / last_error / lost_reason / rotation / rotated_from /
endpoint / account；以及独立的 ``gitcred_capability`` 告警块：
window_s / failures_1h / last_failure_at / last_failure_reason / alert。
即使当前没有租约（create 预检就失败的事故场景），告警块仍会输出。
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

DEFAULT_STATE = "~/.config/bridge/colab-lease.json"


def _capability_summary(doc: dict, now: float) -> dict:
    """读取 executor 发布的 capability bootstrap 失败窗口（无则返回空）。"""
    cap = doc.get("gitcred_capability")
    if not isinstance(cap, dict):
        return {}
    try:
        window_s = max(0, int(cap.get("window_s") or 3600))
    except (TypeError, ValueError):
        window_s = 3600
    try:
        failures = max(0, int(cap.get("failures_1h") or 0))
    except (TypeError, ValueError):
        failures = 0
    try:
        last_at = max(0, int(cap.get("last_failure_at") or 0))
    except (TypeError, ValueError):
        last_at = 0
    # state 文件可能停在最后一次发布：超过窗口后不能继续报警（计数至少为 0）；
    # 窗口内若还有旧事件未刷掉，alert=true 仍成立，因为最近一次失败在窗口内。
    if failures and last_at and now - last_at >= window_s:
        failures = 0
    return {
        "gitcred_capability": {
            "window_s": window_s,
            "failures_1h": failures,
            "last_failure_at": last_at,
            "last_failure_reason": str(cap.get("last_failure_reason") or "")[:400],
            # 外部判定只看这个布尔值；窗口计数 >=1 即告警。
            "alert": failures >= 1,
        }
    }


def summarize(doc: dict, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    leases = doc.get("leases") or []
    capability = _capability_summary(doc, now)
    if not leases:
        return {"status": "none", **capability}
    rec = max(leases, key=lambda r: r.get("updated") or 0)
    expires = rec.get("expires_at") or 0
    return {
        "lease_id": rec.get("id") or "",
        "status": rec.get("status") or "",
        "remaining_s": int(expires - now) if expires else None,
        "degraded": bool(rec.get("degraded")),
        "probe_failures": int(rec.get("probe_failures") or 0),
        "last_probe_at": int(rec.get("last_probe_at") or 0),
        "last_error": (rec.get("last_error") or rec.get("error") or "")[:200],
        "lost_reason": rec.get("lost_reason") or "",
        "rotation": rec.get("rotation") or "",
        "rotated_from": rec.get("rotated_from") or "",
        "endpoint": rec.get("endpoint") or "",
        "account": rec.get("account") or "",
        **capability,
    }


def main(argv: list[str]) -> int:
    path = Path(argv[1] if len(argv) > 1 else DEFAULT_STATE).expanduser()
    try:
        doc = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        print(json.dumps({"status": "unreadable", "error": type(exc).__name__}, ensure_ascii=False))
        return 1
    print(json.dumps(summarize(doc), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
