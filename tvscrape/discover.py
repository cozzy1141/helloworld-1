"""发现层：翻页抓取 tradingview.com/scripts/ 的脚本列表。

站点把整个列表页服务端渲染成 HTML，并在
``<script type="application/prs.init-data+json">`` 块里塞了一份完整的 JSON
feed（total / items[] / next）。直接解析这份内嵌 JSON 即可，无需跑 JS、
无需签名、无需登录。

feed 里每一项已经带有 ``script_id_part`` 与 ``version``，因此发现与取源码
可以完全解耦：先全量建索引，再按需回捞 Pine 源码。
"""

from __future__ import annotations

import json
import logging
import math
import re
from dataclasses import dataclass, field
from urllib.parse import urljoin

log = logging.getLogger("tv.discover")

BASE = "https://www.tradingview.com"
INIT_BLOCK_RE = re.compile(
    r'<script type="application/prs\.init-data\+json">(.*?)</script>', re.S
)

SCRIPT_TYPES = ("indicators", "strategies", "libraries", "all")
SORTS = ("latest_popular", "recent_extended")


def page_url(
    page: int = 1,
    script_type: str | None = None,
    sort: str | None = None,
    access: str | None = "open",
) -> str:
    """构造第 N 页列表 URL（第 1 页为 /scripts/，其余为 /scripts/page-N/）。"""
    path = "/scripts/" if page <= 1 else f"/scripts/page-{page}/"
    params = []
    if script_type:
        params.append(f"script_type={script_type}")
    if sort:
        params.append(f"sort={sort}")
    if access:
        params.append(f"script_access={access}")
    qs = ("?" + "&".join(params)) if params else ""
    return BASE + path + qs


@dataclass
class FeedItem:
    id: int
    uuid: str
    part: str  # "PUB;<32hex>"，pine-facade 取源码的唯一键
    version: str
    name: str
    url: str
    script_type: str
    access: int
    author: str
    description: str
    created_at: str
    likes: int = 0
    views: int = 0
    comments: int = 0
    symbol: str = ""
    exchange: str = ""
    is_picked: bool = False
    raw: dict = field(default_factory=dict)


@dataclass
class Feed:
    total: int
    next_url: str | None
    items: list[FeedItem]

    @property
    def pages(self) -> int:
        return math.ceil(self.total / 24) if self.total else 0


# --------------------------------------------------------------------------
# 解析
# --------------------------------------------------------------------------
def extract_json_blocks(html: str) -> list[dict]:
    out: list[dict] = []
    for m in INIT_BLOCK_RE.finditer(html):
        try:
            out.append(json.loads(m.group(1)))
        except json.JSONDecodeError:
            continue
    return out


def _find_feed(obj) -> dict | None:
    """在 init-data 里广度搜索 {total, items[], next} 形态的 feed 对象。"""
    stack = [obj]
    while stack:
        cur = stack.pop(0)
        if isinstance(cur, dict):
            items = cur.get("items")
            if (
                isinstance(items, list)
                and "total" in cur
                and (not items or "script_id_part" in items[0])
            ):
                return cur
            stack.extend(cur.values())
        elif isinstance(cur, list):
            stack.extend(cur)
    return None


def _norm_item(raw: dict) -> FeedItem | None:
    part = raw.get("script_id_part") or ""
    url = raw.get("chart_url") or ""
    if not part:
        return None
    user = raw.get("user") or {}
    sym = raw.get("symbol") or {}
    uuid = raw.get("image_url") or ""
    if not uuid:
        m = re.search(r"/script/([A-Za-z0-9]+)", url)
        uuid = m.group(1) if m else str(raw.get("id"))
    return FeedItem(
        id=int(raw.get("id") or 0),
        uuid=uuid,
        part=part,
        version=str(raw.get("version") or "1"),
        name=(raw.get("name") or "").strip(),
        url=url if url.startswith("http") else urljoin(BASE, url),
        script_type=raw.get("script_type") or "",
        access=int(raw.get("script_access") or 0),
        author=(user.get("username") or "").strip(),
        description=(raw.get("description") or "").strip(),
        created_at=(raw.get("created_at") or "").strip(),
        likes=int(raw.get("likes_count") or 0),
        views=int(raw.get("views_count") or 0),
        comments=int(raw.get("comments_count") or 0),
        symbol=(sym.get("short_name") or "").strip(),
        exchange=(sym.get("exchange") or "").strip(),
        is_picked=bool(raw.get("is_picked")),
        raw=raw,
    )


# --------------------------------------------------------------------------
# 详情页（可选 enrich 阶段）
# --------------------------------------------------------------------------
def parse_script_page(html: str) -> dict | None:
    """从详情页内嵌的 ssrIdeaData 抽 tags / 真实浏览量 / 更新条数。"""
    ssr = None
    for block in extract_json_blocks(html):
        stack = [block]
        while stack:
            cur = stack.pop(0)
            if isinstance(cur, dict):
                if isinstance(cur.get("ssrIdeaData"), dict):
                    ssr = cur["ssrIdeaData"]
                    break
                stack.extend(cur.values())
            elif isinstance(cur, list):
                stack.extend(cur)
        if ssr:
            break
    if not ssr:
        return None
    return {
        "name": ssr.get("name") or "",
        "views": int(ssr.get("views") or 0),
        "likes": int(ssr.get("likes_count") or 0),
        "comments": int(ssr.get("comments_count") or 0),
        "updates": len(ssr.get("updates") or []),
        "tags": ",".join(
            (t.get("tag") or t.get("title") or "") for t in (ssr.get("tags") or [])
        ),
        "page_title": ssr.get("page_title") or "",
    }


def parse_feed(html: str) -> Feed | None:
    for block in extract_json_blocks(html):
        feed = _find_feed(block)
        if not feed:
            continue
        items = [it for it in (_norm_item(r) for r in feed["items"]) if it]
        nxt = feed.get("next")
        return Feed(
            total=int(feed.get("total") or 0),
            next_url=urljoin(BASE, nxt) if nxt else None,
            items=items,
        )
    return None


# --------------------------------------------------------------------------
# 翻页驱动
# --------------------------------------------------------------------------
def _get_page(client, url: str):
    resp = client.get(url)
    if resp.status != 200:
        return resp, None
    return resp, parse_feed(resp.text)


def discover(
    client,
    script_type: str | None = "strategies",
    sort: str | None = "recent_extended",
    access: str | None = "open",
    start_page: int = 1,
    max_pages: int | None = None,
    on_page=None,
    workers: int = 1,
    skip_page=None,
    known_total: int | None = None,
) -> Feed | None:
    """逐页拉取并回调 ``on_page(page, Feed)``；返回首页 feed（含 total）。

    ``workers > 1`` 时按批次并发取页（页内容独立，顺序不影响结果），
    回调仍严格按页序在主线程执行，保证 DB 写入顺序与早停判断正确。
    回调返回 False 时提前结束。
    """
    from concurrent.futures import ThreadPoolExecutor

    first: Feed | None = None
    seen_total: int | None = known_total
    last_page: int | None = math.ceil(known_total / 24) if known_total else None
    page = start_page
    workers = max(1, int(workers))

    def process(p: int, feed: Feed | None) -> bool:
        """返回 True 表示继续。"""
        nonlocal first, seen_total
        if feed is None:
            log.error("page %d: empty / not a feed, stop", p)
            return False
        if first is None:
            first = feed
            seen_total = feed.total
            log.info(
                "feed total=%d (~%d pages) type=%s sort=%s",
                feed.total,
                feed.pages,
                script_type,
                sort,
            )
        if on_page is not None and on_page(p, feed) is False:
            return False
        if not feed.next_url:
            log.info("page %d: no next link, done", p)
            return False
        return True

    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="tv-page") as ex:
        while True:
            if last_page is not None and page > last_page:
                break
            if max_pages is not None and page - start_page >= max_pages:
                log.info("reached --max-pages=%s, stop", max_pages)
                break
            batch = list(range(page, page + workers))
            if last_page is not None:
                batch = [p for p in batch if p <= last_page]
            if max_pages is not None:
                batch = batch[: max(0, max_pages - (page - start_page))]
            if skip_page is not None:
                # 已抓过 / 已判定无需重抓的页，直接跳过，连请求都不发
                batch = [p for p in batch if not skip_page(p)]
            if not batch:
                page += workers
                continue
            futs = [ex.submit(_get_page, client, page_url(p, script_type, sort, access))
                    for p in batch]
            stop = False
            for p, fut in zip(batch, futs):
                resp, feed = fut.result()
                if feed is None:
                    log.error("page %d -> HTTP %d, stop", p, resp.status)
                    stop = True
                    break
                if not process(p, feed):
                    stop = True
                    break
                # 拿到 total 后推算最后一页，避免白抓
                if seen_total:
                    last_page = math.ceil(seen_total / 24)
            page = batch[-1] + 1
            if stop:
                break
    return first
