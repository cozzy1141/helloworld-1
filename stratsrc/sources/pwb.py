"""Papers With Backtest —— 论文→规则→回测的**摘要**，不是源码。

实测（2026-11-20）
-----------------
* 列表 ``/strategies`` → 200，条目 ``/strategies/<slug>``；
* 实测单个条目页 **0 命中** ``import pandas`` / ``def`` / ``language-python`` —— 代码不在页面上。

结论：这是"有文献出处的规则种子"来源，``has_source=0`` 是**事实**而非抓取失败，
因此保留入库但打独立标记，下游 ``WHERE has_source=1`` 会自然筛掉。
"""

from __future__ import annotations

import re

from ..context import CrawlContext
from ..model import Row, clean_text

NAME = "pwb"
BASE = "https://paperswithbacktest.com"
LIST = f"{BASE}/strategies"

_LINK = re.compile(r'href="/strategies/([a-z0-9][a-z0-9\-]+)"', re.I)
_TITLE = re.compile(r"<h1[^>]*>(.*?)</h1>", re.S | re.I)
_CODE_HINT = re.compile(r"language-python|<pre[^>]*>\s*(?:import|def)\s", re.I)


def parse_list(html: str) -> list[str]:
    """列表页 → 去重保序的 slug（唯一允许的占位页 ``dataset`` 也一并返回，由调用方过滤）。"""
    seen: dict[str, None] = {}
    for slug in _LINK.findall(html or ""):
        seen.setdefault(slug, None)
    return list(seen)


def row_from_page(html: str, slug: str) -> Row:
    title = ""
    m = _TITLE.search(html or "")
    if m:
        title = clean_text(m.group(1))
    has_code = bool(_CODE_HINT.search(html or ""))
    row = Row(
        source_site=NAME,
        source_id=slug,
        url=f"{BASE}/strategies/{slug}",
        title=title or slug.replace("-", " "),
        lang="python" if has_code else "",
        has_source=1 if has_code else 0,
        access="public" if has_code else "abstract",
        notes="" if has_code else "页面无代码块（实测）：规则摘要来源，非策略源码",
    )
    return row


def crawl(ctx: CrawlContext, *, pages: int | None = None) -> dict[str, int]:
    resp = ctx.client.get(LIST)  # type: ignore[attr-defined]
    if resp.status != 200:
        ctx.emit("page_stop", page=1, status=resp.status)
        return {"seen": 0, "new": 0, "with_source": 0}
    slugs = [s for s in parse_list(resp.text) if s not in {"dataset", "code"}]
    ctx.store.mark_page(LIST, NAME, 1, len(slugs))
    ctx.emit("page", page=1, items=len(slugs), new=0)
    for slug in slugs:
        if ctx.should_stop():
            break
        if ctx.store.exists(NAME, slug):
            ctx.emit("skip", id=slug)
            continue
        url = f"{BASE}/strategies/{slug}"
        item = ctx.client.get(url)  # type: ignore[attr-defined]
        if item.status != 200:
            ctx.emit("warn", id=slug, msg=f"HTTP {item.status}")
            continue
        row = row_from_page(item.text, slug)
        row.http_status = item.status
        ctx.save(row)
    return {"seen": ctx.seen, "new": ctx.new, "with_source": ctx.with_source}
