#!/usr/bin/env python3
"""GPU（T4）直跑的纯逻辑层：加速器校验、候选账号排序、分配错误归类。

不碰网络、不碰密钥、不读 vault，因此可以完整离线单测。真正的分配与执行
仍走 `remote_runner.run_code` / `admin_app.App._run_code`，调度状态仍由
`scheduler`（rank / eligibility / on_success / on_failure）维护。
"""

from __future__ import annotations

import sys
from collections.abc import Iterable
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import scheduler as sch  # noqa: E402

#: Colab 接受的加速器名。免费号只有 T4 有资格（L4/A100 会 NOT_ENTITLED），
#: 但校验层不替账号决定资格——资格由分配时的真实报错判定，见 classify_error。
ACCELERATORS: tuple[str, ...] = ("T4", "L4", "A100")
DEFAULT_ACCELERATOR = "T4"
#: 免费档可用的加速器（文档用；实际资格以分配结果为准）。
FREE_TIER_ACCELERATORS: tuple[str, ...] = ("T4",)

#: 分配期错误的归类关键词，与 probe_assign.CLASSIFIERS 同源。
#: 顺序重要：越具体的越靠前。
_ERROR_KEYWORDS: list[tuple[str, tuple[str, ...]]] = [
    (
        "not_entitled",
        (
            "not entitled",
            "entitlement",
            "accelerator is not",
            "no accelerator",
            "unsupported accelerator",
            "permission_denied_accelerator",
        ),
    ),
    ("too_many", ("TooManyAssignments", "too many assignments", "already assigned")),
    ("quota_exceeded", ("QUOTA_EXCEEDED", "quota", "compute units", "rate limit")),
    ("scope_missing", ("SCOPE_NOT_PERMITTED", "insufficient authentication scopes")),
    ("no_token", ("401", "unauthorized", "invalid token", "token expired", "refresh_token")),
]


def validate_accelerator(value: Any) -> str:
    """返回规范化的加速器名；非法值抛 ValueError（调用方转成 ApiError）。"""
    if not isinstance(value, str) or not value:
        raise ValueError("accelerator 不能为空")
    name = value.strip().upper()
    if name not in ACCELERATORS:
        raise ValueError(f"加速器只能是 {' / '.join(ACCELERATORS)}，收到 {value!r}")
    return name


def classify_error(exc: BaseException) -> str:
    """把一次分配/取 token 的异常归类，供换号决策与返回体使用。

    412（已有 runtime）与 400 空 HTML（无资格）都没有关键词可命中，
    probe_assign.classify 是按状态码判的；这里只有异常文本可用，所以
    412/400 类文本也按关键词兜底：含 "412" / "Precondition" 归 too_many，
    含 "400" 且提及 accelerator 归 not_entitled。
    """
    blob = f"{type(exc).__name__}: {exc}"
    lowered = blob.lower()
    if "412" in blob or "precondition" in lowered:
        return "too_many"
    for verdict, needles in _ERROR_KEYWORDS:
        if any(n.lower() in lowered for n in needles):
            return verdict
    if "400" in blob and "accelerator" in lowered:
        return "not_entitled"
    return "unknown"


def order_candidates(
    accounts: Iterable[sch.Account],
    now: float,
    *,
    account: str | None = None,
    holding: Iterable[str] = (),
    min_interval_s: float = sch.DEFAULT_MIN_INTERVAL_S,
) -> tuple[list[sch.Account], list[dict[str, Any]]]:
    """返回 (按尝试顺序排好的候选账号, 完整候选评估表)。

    指定账号时：只校验该账号，不存在返回空候选 + 一行说明（调用方据此报
    unknown_account / no_account）；不指定时：按 rank() 同款排序返回全部
    可用账号，rows 是 sch.rank() 的评估表原样。
    """
    accounts = list(accounts)
    holding_set = set(holding)
    if account:
        rows: list[dict[str, Any]] = []
        for acc in accounts:
            ok, reason = sch.eligibility(
                acc, now, min_interval_s=min_interval_s, holding=acc.slug in holding_set
            )
            rows.append(
                {
                    "slug": acc.slug,
                    "email": acc.email,
                    "ok": ok,
                    "reason": reason,
                    "consecutive_failures": acc.consecutive_failures,
                    "last_used": acc.last_used,
                    "cooldown_until": acc.cooldown_until,
                }
            )
        target = next((a for a in accounts if a.slug == account), None)
        if target is None:
            return [], rows
        ok, _reason = sch.eligibility(
            target, now, min_interval_s=min_interval_s, holding=target.slug in holding_set
        )
        return ([target] if ok else []), rows
    _chosen, rows = sch.rank(accounts, now, min_interval_s=min_interval_s, holding=holding_set)
    usable = [a for a in accounts if a.slug not in holding_set]
    usable = [
        a
        for a in usable
        if sch.eligibility(a, now, min_interval_s=min_interval_s, holding=False)[0]
    ]
    # 与 sch.rank 同款排序：失败少的优先，其次最久没用的优先，最后 slug 保序。
    usable.sort(key=lambda a: (a.consecutive_failures, a.last_used or 0.0, a.slug))
    return usable, rows
