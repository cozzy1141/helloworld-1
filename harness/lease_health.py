#!/usr/bin/env python3
"""Colab 租约健康摘要：一行 JSON。

用法：
    python3 harness/lease_health.py [state-file]

state-file 默认 ~/.config/bridge/colab-lease.json（与 admin 的
--lease-state-file 一致）。取 updated 最大的那条租约（与 bridge
LeaseFor“取最新的一条”一致）。没有租约时输出 {"status": "none"}。

输出字段：lease_id / status / remaining_s / degraded / probe_failures /
last_probe_at / last_error / lost_reason / rotation / rotated_from /
endpoint / account。
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

DEFAULT_STATE = "~/.config/bridge/colab-lease.json"


def summarize(doc: dict, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    leases = doc.get("leases") or []
    if not leases:
        return {"status": "none"}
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
    }


def main(argv: list[str]) -> int:
    path = Path(argv[1] if len(argv) > 1 else DEFAULT_STATE).expanduser()
    try:
        doc = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        print(json.dumps({"status": "unreadable", "error": type(exc).__name__},
                         ensure_ascii=False))
        return 1
    print(json.dumps(summarize(doc), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
