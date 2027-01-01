"""来源注册表。新增一个站点 = 加一个模块 + 在这里挂一行。"""

from __future__ import annotations

from . import github, mql5, prorealcode, pwb

REGISTRY = {
    "prorealcode": prorealcode,
    "mql5": mql5,
    "github": github,
    "pwb": pwb,
}

# 便于 CLI 打印：站点 → 一句话定位 + 实测可达性
BLURB = {
    "prorealcode": "ProRealCode / ProRealTime 代码（WP REST，全量可分页，~95% 帖子带代码）",
    "mql5": "MQL5 Code Base（顺序 ID + 匿名直下 .mq5/.mq4）",
    "github": "freqtrade / jesse 示例策略（git clone，无速率限制）",
    "pwb": "Papers With Backtest（论文→规则摘要，实测无代码块：has_source=0）",
}


def get(name: str):
    try:
        return REGISTRY[name]
    except KeyError:
        raise SystemExit(
            f"未知来源 {name!r}；可选：{', '.join(sorted(REGISTRY))}"
        ) from None
