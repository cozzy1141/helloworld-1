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

小样本账号（TIER-SMALL-SAMPLE-FIX-20261212）
--------------------------------------------
档位是**统计推断**，样本不足时推断不成立。2026-12-12 实测：9 个 Colab 账号里
6 个（cozzy1141/1147/1148/1149/1163/1174）样本 ``n=0`` 或 ``n=2`` 却被钉成
T4，而 T4 又禁止接班/扩容 → 没有数据就不运行，不运行就永远没有数据，冷启动
死循环（11:13 唯一非 T4 账号掉线后池子 1→0）。

因此本加载器对**小样本 T4** 解除钉死：不写进 ``tiers``（于是按未知档位 =
T3 等效、有资格处理），只在 ``small_sample`` 里留痕。判定输入（任一即可）：

* 条目里的样本数字段：``n`` / ``samples`` / ``sample_n`` / ``sample_size`` /
  ``observations`` / ``deaths`` / ``events``；
* 条目显式声明 ``probe_eligible`` / ``small_sample`` = true。

样本数契约（TIER-CONTRACT-20261212）
-----------------------------------
生成器（控制面 ``~/bin/survival-tiers.py``，**不在本仓库**）实际写出的格式
（2026-12-12 14:17 现场核实）把样本数放在**顶层** ``stats``，而 ``tiers`` 仍是
扁平的 ``slug -> "T3"``：

.. code-block:: json

    {
      "updated_at": "2026-12-12T14:17:05Z",
      "tiers": {"primary": "T4", "cozzy1141": "T3"},
      "stats": {
        "primary":   {"n": 88, "note": "recomputed"},
        "cozzy1141": {"n": 1,  "note": "small-sample keep"}
      }
    }

旧加载器只看条目内部字段，于是这种文件永远读到 ``samples={}`` —— 契约不一致
导致 4651 的小样本解除钉死根本没触发。现在两者都认（任一即可）：

1. **现行格式（顶层 stats，必须支持）**：``stats.<slug>.n``（别名同
   ``SAMPLE_KEYS``），可选 ``stats.<slug>.probe_eligible``；
2. **条目内联格式（向后兼容）**：``tiers.<slug>`` 为对象时读
   ``tier`` + ``n`` / ``probe_eligible``，或 ``tiers`` 为列表时读每项；
3. **显式新格式（可选，生成器可逐步迁移）**：顶层
   ``"samples": {"<slug>": <n>}`` 与 ``"probe_eligible": ["<slug>", ...]``
   或 ``{"<slug>": true}``。

生成器侧最小配套改动（控制面，lane 无 SSH，需人执行）：现行 ``stats`` 已经
写了 ``n``，**不改也能生效**；建议额外在每个 ``stats.<slug>`` 里加
``"probe_eligible": <bool>``（无样本/样本不足时为 true），并在日志里打印
``small-sample keep`` 的账号名，便于核对。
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

#: 小样本阈值（观测条数）。低于它的档位判定不可信：**小样本账号不得被钉死 T4**。
#: 现场证据：6 个账号 n=0/n=2 被钉 T4 → 永不运行 → 永无样本（冷启动死循环）；
#: 真 T4 的 primary 有 88 次 bootstrap 失败、cozzy1178 有 40 次，样本远超阈值。
#: 取 3 只解除“0–2 条观测”的钉死，不会放过已有 3 条以上观测的真 T4。
MIN_TIER_SAMPLE_N: int = 3

#: 条目里可识别为“样本数”的键（生成器写哪一种都认）。
SAMPLE_KEYS: tuple[str, ...] = (
    "n",
    "samples",
    "sample_n",
    "sample_size",
    "observations",
    "deaths",
    "events",
)

#: 条目里可显式声明“探针级/小样本”的键（生成器可直接标注，无需给数字）。
PROBE_KEYS: tuple[str, ...] = ("probe_eligible", "small_sample")

#: 顶层“每账号统计”容器键。现行控制面生成器把样本数写在 ``stats.<slug>.n``，
#: 而 ``tiers`` 仍是扁平的 ``slug -> "T3"``（TIER-CONTRACT-20261212）。
STATS_CONTAINER_KEYS: tuple[str, ...] = ("stats", "accounts")

#: 顶层“每账号样本数”映射键（可选新格式：``{"<slug>": <n>}``）。
TOP_SAMPLES_KEYS: tuple[str, ...] = ("samples", "sample_counts", "sample_sizes")

#: 顶层“探针级账号”列表/映射键（可选新格式）。
TOP_PROBE_KEYS: tuple[str, ...] = (
    "probe_eligible",
    "probe_eligible_accounts",
    "small_sample_accounts",
)

#: 只有 T4 会被小样本规则解除钉死（T1/T2/T3 保持原样：保守，不动既有排序）。
DEMOTABLE_SMALL_SAMPLE_TIERS: frozenset[str] = frozenset({"T4"})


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


def _entry_samples(value: dict[str, Any]) -> int | None:
    """条目里的样本数（``n``/``samples``/…）；缺失或不可解析时返回 None。"""
    for key in SAMPLE_KEYS:
        if key not in value:
            continue
        raw = value[key]
        if isinstance(raw, bool) or raw is None:
            continue
        if isinstance(raw, (int, float)):
            return max(0, int(raw))
        text = str(raw).strip()
        if not text:
            continue
        try:
            return max(0, int(float(text)))
        except ValueError:
            continue
    return None


def _probe_flag(raw: Any) -> bool:
    """把 ``probe_eligible`` 一类的值归一成布尔（bool/数字/字符串都认）。"""
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return bool(raw)
    if isinstance(raw, str):
        return raw.strip().lower() in {"1", "true", "yes", "on", "probe"}
    return False


def _entry_probe(value: dict[str, Any]) -> bool:
    """条目是否显式声明“探针级/小样本”（``probe_eligible``/``small_sample``）。"""
    return any(_probe_flag(value.get(key)) for key in PROBE_KEYS)


def _extract_top_level_counts(
    payload: dict[str, Any],
) -> tuple[dict[str, int], set[str]]:
    """读**顶层**统计里的每账号样本数与探针标记。

    兼容：

    * 现行生成器格式：``stats: {"<slug>": {"n": 1, "note": "small-sample keep"}}``
      （``accounts`` 同义）；
    * 可选新格式：``samples: {"<slug>": <n>}``；
    * 可选新格式：``probe_eligible: ["<slug>", ...]`` 或 ``{"<slug>": true}``。

    非账号键（例如 ``stats.total`` 这类汇总指标，或 ``"T4"`` 档位映射）忽略。
    """
    samples: dict[str, int] = {}
    probe: set[str] = set()
    for container_key in STATS_CONTAINER_KEYS:
        container = payload.get(container_key)
        if not isinstance(container, dict):
            continue
        for name, value in container.items():
            if not isinstance(name, str) or not name:
                continue
            if normalize_tier(name):
                # 形如 ``{"T4": {...}}`` 的档位映射，不是账号条目。
                continue
            if isinstance(value, dict):
                count = _entry_samples(value)
                if count is not None:
                    samples.setdefault(name, count)
                if _entry_probe(value):
                    probe.add(name)
            elif isinstance(value, (int, float)) and not isinstance(value, bool):
                samples.setdefault(name, max(0, int(value)))
    for key in TOP_SAMPLES_KEYS:
        container = payload.get(key)
        if not isinstance(container, dict):
            continue
        for name, value in container.items():
            if not isinstance(name, str) or not name:
                continue
            if isinstance(value, bool):
                if value:
                    probe.add(name)
                continue
            count = _entry_samples({"n": value})
            if count is not None:
                samples.setdefault(name, count)
    for key in TOP_PROBE_KEYS:
        container = payload.get(key)
        if isinstance(container, dict):
            for name, value in container.items():
                if isinstance(name, str) and name and _probe_flag(value):
                    probe.add(name)
        elif isinstance(container, (list, tuple, set)):
            for name in container:
                if isinstance(name, str) and name:
                    probe.add(name)
    return samples, probe


def _iter_entries(tiers_field: Any) -> Iterator[tuple[str, str, int | None, bool]]:
    """从各种 ``tiers`` 形态里产出 ``(name, tier, samples, probe_eligible)``。"""
    if isinstance(tiers_field, dict):
        for key, value in tiers_field.items():
            as_tier = normalize_tier(key)
            if as_tier:
                # key 本身是档位：value 是账号名列表/映射。
                if isinstance(value, (list, tuple, set)):
                    for name in value:
                        if isinstance(name, str) and name:
                            # 纯名字列表没有样本数字段。
                            yield name, as_tier, None, False
                elif isinstance(value, dict):
                    name = _entry_name(value)
                    tier = normalize_tier(value.get("tier")) or as_tier
                    if name:
                        yield name, tier, _entry_samples(value), _entry_probe(value)
                continue
            # key 是账号名：value 是档位或带 tier 的对象。
            if isinstance(value, dict):
                tier = normalize_tier(
                    value.get("tier") or value.get("level") or value.get("grade")
                )
                if tier:
                    yield str(key), tier, _entry_samples(value), _entry_probe(value)
            else:
                tier = normalize_tier(value)
                if tier:
                    yield str(key), tier, None, False
    elif isinstance(tiers_field, (list, tuple)):
        for item in tiers_field:
            if not isinstance(item, dict):
                continue
            name = _entry_name(item)
            tier = normalize_tier(item.get("tier") or item.get("level") or item.get("grade"))
            if name and tier:
                yield name, tier, _entry_samples(item), _entry_probe(item)


@dataclass(frozen=True)
class TierSnapshot:
    """一次加载结果的不可变快照。``tiers`` 为空即表示“无档位，走回落”。"""

    tiers: dict[str, str] = field(default_factory=dict)
    updated_at: float | None = None
    path: str = ""
    #: ok / missing / stale / invalid / unreadable / error
    reason: str = "missing"
    #: 档位文件里读到的每账号样本数（``n``/``samples``/…），未知的不收录。
    samples: dict[str, int] = field(default_factory=dict)
    #: 被小样本规则解除钉死的账号 → 文件里原本写的档位（当前只针对 T4）。
    #: 这些账号不在 ``tiers`` 里（按未知档位 = T3 等效处理），但保留痕迹供日志/排障。
    small_sample: dict[str, str] = field(default_factory=dict)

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

    def sample_for(self, *names: str | None) -> int | None:
        """账号的档位样本数；文件里没写数字时返回 None（未知）。"""
        for name in names:
            if not name:
                continue
            value = self.samples.get(str(name))
            if value is not None:
                return value
        return None

    def is_small_sample(self, *names: str | None) -> bool:
        """账号是否被小样本规则判为“档位不可信”（探针级、有资格运行）。"""
        for name in names:
            if not name:
                continue
            if str(name) in self.small_sample:
                return True
            value = self.samples.get(str(name))
            if value is not None and value < MIN_TIER_SAMPLE_N:
                return True
        return False

    def as_dict(self) -> dict[str, Any]:
        return {
            "tiers": dict(self.tiers),
            "updated_at": self.updated_at,
            "path": self.path,
            "reason": self.reason,
            "available": self.available,
            "samples": dict(self.samples),
            "small_sample": dict(self.small_sample),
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
    raw_tiers: dict[str, str] = {}
    samples: dict[str, int] = {}
    probe_names: set[str] = set()
    for name, tier, count, probe in _iter_entries(tiers_field):
        raw_tiers.setdefault(name, tier)
        if count is not None:
            samples.setdefault(name, count)
        if probe:
            probe_names.add(name)
    # 顶层统计（现行生成器的 ``stats.<slug>.n``）：这才是 2026-12-12 现场文件
    # 真正写样本数的地方；条目内联字段优先，顶层值只补缺（TIER-CONTRACT-20261212）。
    # 只收录已出现在 ``tiers`` 里的账号：无档位的账号本来就不受门控，不需要
    # 靠样本数“解除钉死”，不把噪声扩到快照之外。
    top_samples, top_probe = _extract_top_level_counts(payload)
    for name, count in top_samples.items():
        if name in raw_tiers:
            samples.setdefault(name, count)
    probe_names |= {name for name in top_probe if name in raw_tiers}
    # 小样本 T4 解除钉死（TIER-SMALL-SAMPLE-FIX-20261212）：样本不足时档位推断
    # 不成立，钉在 T4 等于“永不运行 → 永无样本”的冷启动死循环。这类账号按未知
    # 档位处理（T3 等效、有资格），只在 small_sample 里留痕。
    tiers: dict[str, str] = {}
    small_sample: dict[str, str] = {}
    for name, tier in raw_tiers.items():
        count = samples.get(name)
        demoted = tier in DEMOTABLE_SMALL_SAMPLE_TIERS and (
            name in probe_names or (count is not None and count < MIN_TIER_SAMPLE_N)
        )
        if demoted:
            small_sample[name] = tier
            continue
        tiers[name] = tier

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
        samples=samples,
        small_sample=small_sample,
    )


__all__ = [
    "DEMOTABLE_SMALL_SAMPLE_TIERS",
    "MAX_TIER_AGE_S",
    "MIN_TIER_SAMPLE_N",
    "PROBE_KEYS",
    "SAMPLE_KEYS",
    "STATS_CONTAINER_KEYS",
    "TIER_ORDER",
    "TIERS_PATH_ENV",
    "TOP_PROBE_KEYS",
    "TOP_SAMPLES_KEYS",
    "TierSnapshot",
    "default_tiers_path",
    "load_tiers",
    "normalize_tier",
]
