#!/usr/bin/env python3
"""账号存活档位（T1–T4）的只读加载器。

数据源：``~/.local/state/colab-lab/survival-tiers.json``，由外部
``survival-tiers.py`` 每小时更新。调度层（``rotation``）只把档位当作
**排序/资格提示**，不做任何决策依赖：

* 文件缺失 / 损坏 / 过期（超过 ``MAX_TIER_AGE_S``）时返回空档位，
  调用方自动回落到原有选号逻辑，绝不阻塞 tick；
* 本模块只读文件，不写状态、不发网络请求。

兼容的 ``tiers`` 结构（任一即可，未收录的账号返回空字符串）：

* ``{"tiers": {"<slug>": "T1", ...}}``
* ``{"tiers": {"T1": ["slug-a", "slug-b"], ...}}``
* ``{"tiers": {"<slug>": {"tier": "T1", ...}}}``
* ``{"tiers": [{"slug": "...", "tier": "T1"}, ...]}``

顶层可带 ``updated_at`` / ``updated`` / ``generated_at`` / ``timestamp``
（epoch 秒或 ISO8601）；缺省时用文件 mtime 判定新鲜度。
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

import config

#: 档位从高到低（T1 最好）。
TIER_ORDER: tuple[str, ...] = ("T1", "T2", "T3", "T4")

#: 档位文件超过这个年龄即视为过期，回落原有选号逻辑（2 小时）。
MAX_TIER_AGE_S: float = 2 * 3600.0

#: 档位文件路径的环境变量覆盖（测试/部署用）。
TIERS_PATH_ENV = "COLAB_LAB_SURVIVAL_TIERS"


def default_tiers_path() -> Path:
    raw = os.environ.get(TIERS_PATH_ENV)
    if raw:
        return Path(raw).expanduser()
    return config.state_dir() / "survival-tiers.json"


def normalize_tier(value: Any) -> str:
    """把任意写法归一成 ``T1``–``T4``；无法识别返回空字符串。"""
    if value is None:
        return ""
    if isinstance(value, bool):
        return ""
    text = str(value).strip().upper()
    if text in TIER_ORDER:
        return text
    if text in {"1", "2", "3", "4"}:
        return f"T{text}"
    return ""


def _parse_ts(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        pass
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def _extract_updated_at(payload: dict[str, Any]) -> float | None:
    for key in ("updated_at", "updated", "generated_at", "generated", "timestamp", "ts"):
        if key in payload:
            parsed = _parse_ts(payload[key])
            if parsed is not None:
                return parsed
    return None


def _entry_name(value: dict[str, Any]) -> str:
    for key in ("slug", "account", "backend", "name"):
        raw = value.get(key)
        if raw:
            return str(raw)
    return ""


def _iter_entries(tiers_field: Any) -> Iterator[tuple[str, str]]:
    """从各种 ``tiers`` 形态里产出 ``(name, tier)``。"""
    if isinstance(tiers_field, dict):
        for key, value in tiers_field.items():
            as_tier = normalize_tier(key)
            if as_tier:
                # key 本身是档位：value 是账号名列表/映射。
                if isinstance(value, (list, tuple, set)):
                    for name in value:
                        if isinstance(name, str) and name:
                            yield name, as_tier
                elif isinstance(value, dict):
                    name = _entry_name(value)
                    tier = normalize_tier(value.get("tier")) or as_tier
                    if name:
                        yield name, tier
                continue
            # key 是账号名：value 是档位或带 tier 的对象。
            if isinstance(value, dict):
                tier = normalize_tier(
                    value.get("tier") or value.get("level") or value.get("grade")
                )
                if tier:
                    yield str(key), tier
            else:
                tier = normalize_tier(value)
                if tier:
                    yield str(key), tier
    elif isinstance(tiers_field, (list, tuple)):
        for item in tiers_field:
            if not isinstance(item, dict):
                continue
            name = _entry_name(item)
            tier = normalize_tier(item.get("tier") or item.get("level") or item.get("grade"))
            if name and tier:
                yield name, tier


@dataclass(frozen=True)
class TierSnapshot:
    """一次加载结果的不可变快照。``tiers`` 为空即表示“无档位，走回落”。"""

    tiers: dict[str, str] = field(default_factory=dict)
    updated_at: float | None = None
    path: str = ""
    #: ok / missing / stale / invalid / unreadable / error
    reason: str = "missing"

    @property
    def available(self) -> bool:
        return bool(self.tiers)

    def tier_for(self, *names: str | None) -> str:
        for name in names:
            if not name:
                continue
            tier = self.tiers.get(str(name))
            if tier:
                return tier
        return ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "tiers": dict(self.tiers),
            "updated_at": self.updated_at,
            "path": self.path,
            "reason": self.reason,
            "available": self.available,
        }


def load_tiers(
    path: str | Path | None = None,
    *,
    now: float | None = None,
    max_age_s: float = MAX_TIER_AGE_S,
) -> TierSnapshot:
    """读档位文件；任何异常都降级为空快照（不抛出）。"""
    target = Path(path).expanduser() if path is not None else default_tiers_path()
    now_ts = time.time() if now is None else float(now)
    try:
        raw = target.read_text(encoding="utf-8")
    except FileNotFoundError:
        return TierSnapshot(path=str(target), reason="missing")
    except OSError:
        return TierSnapshot(path=str(target), reason="unreadable")
    try:
        payload = json.loads(raw)
    except (ValueError, TypeError):
        return TierSnapshot(path=str(target), reason="invalid")
    if not isinstance(payload, dict):
        return TierSnapshot(path=str(target), reason="invalid")

    tiers_field = payload.get("tiers", payload)
    tiers: dict[str, str] = {}
    for name, tier in _iter_entries(tiers_field):
        tiers.setdefault(name, tier)

    updated_at = _extract_updated_at(payload)
    if updated_at is None:
        try:
            updated_at = target.stat().st_mtime
        except OSError:
            updated_at = None
    if updated_at is not None and (now_ts - updated_at) > max_age_s:
        # 过期：保留 updated_at 供观测，但清空档位以强制回落。
        return TierSnapshot(tiers={}, updated_at=updated_at, path=str(target), reason="stale")
    return TierSnapshot(
        tiers=tiers,
        updated_at=updated_at,
        path=str(target),
        reason="ok",
    )


__all__ = [
    "MAX_TIER_AGE_S",
    "TIER_ORDER",
    "TIERS_PATH_ENV",
    "TierSnapshot",
    "default_tiers_path",
    "load_tiers",
    "normalize_tier",
]
