#!/usr/bin/env python3
"""Shared sentinel lease policy and marker handling.

The marker is intentionally small and provider neutral.  The current format is::

    {"leases": {"lease-id": {"provider": "kaggle", "slot": 2,
                                "mode": "busy", "since": 1730000000}}}

A legacy ``{"lease_id": "..."}`` marker is accepted as a single lease.  This
module has no provider API side effects; controllers decide how to apply the
returned policy.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

SENTINEL_STATE_ENV = "COLAB_LAB_SENTINEL_STATE"
DEFAULT_SENTINEL_STATE = "~/.local/state/colab-lab/kaggle-sentinel.json"
SURVIVAL_LOG_ENV = "COLAB_LAB_SURVIVAL_LOG"
SENTINEL_MAX_AGE_S = 14 * 24 * 3600
SENTINEL_DEATH_LIMIT = 20
KAGGLE_SENTINEL_MAX_S = 13 * 3600


def _number(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def state_path(path: str | Path | None = None) -> Path:
    return Path(path or os.environ.get(SENTINEL_STATE_ENV, DEFAULT_SENTINEL_STATE)).expanduser()


def normalize_marker(doc: Any) -> dict[str, Any]:
    """Return a v2 marker shape while preserving disabled metadata."""
    if not isinstance(doc, dict):
        return {"leases": {}}
    leases = doc.get("leases")
    if isinstance(leases, dict):
        rows = {
            str(lease_id): dict(row)
            for lease_id, row in leases.items()
            if isinstance(row, dict) and str(lease_id)
        }
    else:
        rows = {}
    # Legacy host patch format: lease_id plus optional provider/slot/mode/since.
    legacy_id = str(doc.get("lease_id") or "").strip()
    if legacy_id and legacy_id not in rows:
        rows[legacy_id] = {
            "provider": str(doc.get("provider") or "kaggle"),
            "slot": int(_number(doc.get("slot"), 0)),
            "mode": str(doc.get("mode") or "busy"),
            "since": _number(doc.get("since") or doc.get("started"), 0),
        }
    out = dict(doc)
    out.pop("lease_id", None)
    out["leases"] = rows
    return out


def load_marker(path: str | Path | None = None) -> dict[str, Any]:
    try:
        doc = json.loads(state_path(path).read_text())
    except (OSError, ValueError):
        return {"leases": {}}
    return normalize_marker(doc)


def marker_lease(doc: Any, lease_id: str) -> dict[str, Any] | None:
    rows = normalize_marker(doc).get("leases", {})
    row = rows.get(str(lease_id))
    return dict(row) if isinstance(row, dict) else None


def is_sentinel(rec: dict[str, Any] | None, marker: Any = None) -> bool:
    if not isinstance(rec, dict):
        return False
    if bool(rec.get("sentinel")):
        return True
    if marker is not None and marker_lease(marker, str(rec.get("id") or "")) is not None:
        return True
    return False


def sentinel_provider(rec: dict[str, Any]) -> str:
    provider = str(rec.get("provider") or rec.get("kind") or "").lower()
    if provider in {"kaggle", "modelscope", "colab"}:
        return provider
    backend = str(rec.get("backend") or "").lower()
    return next((name for name in ("kaggle", "modelscope", "colab") if name in backend), "")


def sentinel_policy(rec: dict[str, Any], now: float | None = None) -> dict[str, Any]:
    """Compute sentinel lifecycle fields without changing the record."""
    started = _number(rec.get("started") or rec.get("created") or now, 0)
    provider = sentinel_provider(rec)
    existing_expiry = _number(rec.get("expires_at"), 0)
    if provider == "kaggle" and started:
        expires_at = int(started + KAGGLE_SENTINEL_MAX_S)
    else:
        expires_at = int(existing_expiry)
    return {
        "expires_at": expires_at,
        "drain_at": int(expires_at),
        "skip_drain": provider in {"kaggle", "modelscope", "colab"},
        "skip_successor_preopen": True,
    }


def sentinel_slot(max_concurrent: int, enabled: bool = True, configured_slot: int | None = None) -> int | None:
    """Return the default sentinel slot (zero based), or None when disabled."""
    if not enabled or int(max_concurrent) < 3:
        return None
    return 2 if configured_slot is None else max(0, int(configured_slot))


def generation_mode(generation: int, busy_on_even: bool = True) -> str:
    even = int(generation) % 2 == 0
    return "busy" if even == bool(busy_on_even) else "idle"


def colab_sentinel_account(account: str, accounts: list[str] | tuple[str, ...] = ()) -> bool:
    configured = set(accounts or ("cozzy1147", "cozzy1180"))
    return str(account) in configured


def survival_death_count(path: str | Path | None, provider: str, mode: str) -> int:
    """Count death/lost rows for one provider/mode; missing logs mean zero."""
    if not path:
        path = os.environ.get(SURVIVAL_LOG_ENV, "")
    if not path:
        return 0
    count = 0
    try:
        lines = Path(path).expanduser().read_text().splitlines()
    except OSError:
        return 0
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        if str(row.get("provider") or row.get("kind") or "").lower() != str(provider).lower():
            continue
        if str(row.get("mode") or "").lower() != str(mode).lower():
            continue
        event = str(row.get("event") or row.get("type") or row.get("status") or "").lower()
        if event in {"death", "lost", "failed", "dead", "survival_death"} or row.get("dead") is True:
            count += 1
    return count


def disabled_reason(
    rec: dict[str, Any], now: float, *, death_count: int, enabled_since: float | None = None
) -> str:
    if death_count >= SENTINEL_DEATH_LIMIT:
        return f"death_count>={SENTINEL_DEATH_LIMIT}"
    since = _number(enabled_since if enabled_since is not None else rec.get("sentinel_since"), 0)
    if since and now - since >= SENTINEL_MAX_AGE_S:
        return "enabled_for_14_days"
    return ""


def apply_policy(rec: dict[str, Any], now: float | None = None) -> dict[str, Any]:
    """Apply computed policy fields to an internal lease record."""
    if not is_sentinel(rec):
        return rec
    policy = sentinel_policy(rec, now)
    rec.update(policy)
    rec["sentinel"] = True
    rec.setdefault("sentinel_mode", "busy")
    return rec
