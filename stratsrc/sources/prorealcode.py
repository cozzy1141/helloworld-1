"""ProRealCode —— WordPress REST 就是官方批量接口。

实测（2026-11-20）
-----------------
* ``GET /wp-json/wp/v2/posts?per_page=100&page=N&_fields=...`` → 200，JSON，含 ``content.rendered``；
* 抽样 20 条帖子，**19 条正文带 ``<pre>`` 代码块**（``DEFPARAM`` / ``IF ... THEN``）；
* 列表页 ``/prorealtime-indicators/`` 的条目链接是 JS 渲染的，HTML 里拿不到 —— 别去解析它。

所以取数只走 REST，不碰 HTML 列表页；这也是本仓库中最容易二次接入的来源。
"""

from __future__ import annotations

import re
from typing import Any, Iterable

from ..context import CrawlContext
from ..model import Row, code_text

NAME = "prorealcode"
BASE = "https://www.prorealcode.com"
API = f"{BASE}/wp-json/wp/v2/posts"
FIELDS = "id,date,link,title,content,excerpt"
PER_PAGE = 100

_AUTHOR = re.compile(r"Author:\s*([^\n<]+)", re.I)


def parse_posts(items: Iterable[dict[str, Any]]) -> list[Row]:
    """纯函数：WP posts JSON → 行。测试直接喂 fixture，不联网。"""
    rows: list[Row] = []
    for it in items:
        content = ((it.get("content") or {}).get("rendered") or "")
        title = ((it.get("title") or {}).get("rendered") or "")
        code = code_text(content)
        m = _AUTHOR.search(code)
        row = Row.from_code(
            source_site=NAME,
            source_id=it.get("id"),
            url=it.get("link") or "",
            title=title,
            author=(m.group(1).strip() if m else ""),
            code=code,
            notes="" if code else "正文无 <pre> 代码块（纯文字帖）",
        )
        row.kind_hint = row.kind_hint or ("indicator" if "screener" in title.lower() else "")
        rows.append(row)
    return rows


def crawl(ctx: CrawlContext, *, pages: int | None = None) -> dict[str, int]:
    max_pages = ctx.max_pages or pages or 0
    page = 1
    while not ctx.should_stop():
        if max_pages and page > max_pages:
            break
        url = f"{API}?per_page={PER_PAGE}&page={page}&_fields={FIELDS}"
        resp = ctx.client.get(url)  # type: ignore[attr-defined]
        # WP 在越界页返回 400 rest_post_invalid_page_number，_fields 元数据也可能 400
        if resp.status != 200:
            ctx.emit("page_stop", page=page, status=resp.status)
            break
        try:
            items = resp.json()
        except ValueError:
            ctx.emit("page_stop", page=page, status=resp.status, why="not json")
            break
        if not isinstance(items, list) or not items:
            break

        rows = parse_posts(items)
        ctx.store.mark_page(url, NAME, page, len(rows))
        for row in rows:
            if ctx.store.exists(NAME, row.source_id):
                ctx.emit("skip", id=row.source_id)
                continue
            row.blob_path = ctx.save_blob(NAME, row.source_id, row.code_text, "prt")
            ctx.save(row)
            if ctx.should_stop():
                break
        ctx.emit("page", page=page, items=len(rows), new=ctx.new)
        page += 1
    return {"seen": ctx.seen, "new": ctx.new, "with_source": ctx.with_source}
