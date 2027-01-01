"""对外接口层（Python SDK）。

所有能力收敛成 ``Crawler`` 一个类，CLI 与 HTTP 服务都只是它的薄壳：

    from tvscrape import Crawler

    with Crawler(data_dir="data") as tv:
        tv.discover(type="strategies", sort="recent_extended", max_pages=2)
        tv.fetch(limit=100, where="likes>=50")
        tv.enrich(limit=100)
        top = tv.list_scripts(strategy_only=True, min_likes=200)
        tv.export()          # -> {"jsonl": "...", "csv": "...", "count": N}

约定
----
* 所有返回值都是纯 dict / dataclass，可直接 ``json.dumps``；
* 网络方法（discover / fetch / enrich）走**按 host 限速 + 并发**模型：
  并发只用来吃掉 RTT，对端的每秒请求数由 ``rate`` 决定，不会因为多线程而加压；
* 本地方法（list / search / get / stats / export / source）不联网，可随意高频调用。
"""

from __future__ import annotations

import json
import os
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from typing import Callable

from . import discover as disc
from . import pine as pine_parser
from . import source as src_mod
from . import store
from .net import DEFAULT_UA, PoliteClient, load_cookie_file

__all__ = [
    "Crawler",
    "DiscoverResult",
    "FetchResult",
    "EnrichResult",
    "SCRIPT_TYPES",
    "SORTS",
    "query_scripts",
    "search_scripts",
    "find_script",
    "read_source",
    "row_to_dict",
]

SCRIPT_TYPES = disc.SCRIPT_TYPES
SORTS = disc.SORTS


@dataclass
class DiscoverResult:
    total: int = 0
    pages: int = 0
    pages_done: int = 0
    pages_skipped: int = 0
    added: int = 0
    updated: int = 0
    requests: int = 0
    cache_hits: int = 0
    elapsed: float = 0.0
    stopped_early: bool = False
    error: str = ""


@dataclass
class FetchResult:
    ok: int = 0
    protected: int = 0
    failed: int = 0
    requests: int = 0
    elapsed: float = 0.0
    items: list[dict] = field(default_factory=list)
    cancelled: bool = False

    @property
    def rate(self) -> float:
        return round(len(self.items) / self.elapsed, 2) if self.elapsed else 0.0


@dataclass
class EnrichResult:
    ok: int = 0
    miss: int = 0
    requests: int = 0
    elapsed: float = 0.0
    items: list[dict] = field(default_factory=list)
    cancelled: bool = False


def _row_to_dict(row) -> dict:
    d = {k: row[k] for k in row.keys()}
    d["params"] = json.loads(row["params_json"] or "{}") if "params_json" in row.keys() else {}
    d["stats"] = json.loads(row["stats_json"] or "{}") if "stats_json" in row.keys() else {}
    d.pop("params_json", None)
    d.pop("stats_json", None)
    if d.get("tags"):
        d["tag_list"] = [t for t in d["tags"].split(",") if t]
    return d


row_to_dict = _row_to_dict


# --------------------------------------------------------------------------
# 纯本地查询（不联网，CLI / HTTP / SDK 共用）
# --------------------------------------------------------------------------
ORDER_BY = {
    "likes": "likes DESC, id DESC",
    "recent": "created_at DESC, id DESC",
    "views": "views DESC, id DESC",
    "name": "name ASC",
}


def query_scripts(
    conn,
    strategy_only: bool = False,
    min_likes: int = 0,
    script_type: str | None = None,
    status: str | None = None,
    with_source: bool = False,
    order_by: str = "likes",
    limit: int = 100,
    offset: int = 0,
) -> list[dict]:
    clauses, params = [], []
    if strategy_only:
        clauses.append("is_strategy=1")
    if min_likes:
        clauses.append("likes >= ?")
        params.append(min_likes)
    if script_type:
        clauses.append("script_type = ?")
        params.append(script_type)
    if status:
        clauses.append("status = ?")
        params.append(status)
    if with_source:
        clauses.append("source_len > 0")
    sql = "SELECT * FROM scripts"
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += f" ORDER BY {ORDER_BY.get(order_by, ORDER_BY['likes'])} LIMIT ? OFFSET ?"
    params += [int(limit), int(offset)]
    return [_row_to_dict(r) for r in conn.execute(sql, params)]


def search_scripts(conn, query: str, strategy_only: bool = False, limit: int = 50) -> list[dict]:
    like = f"%{query}%"
    sql = (
        "SELECT * FROM scripts WHERE (name LIKE ? OR description LIKE ? OR tags LIKE ?"
        " OR author LIKE ?)"
    )
    params: list = [like, like, like, like]
    if strategy_only:
        sql += " AND is_strategy=1"
    sql += " ORDER BY likes DESC LIMIT ?"
    params.append(int(limit))
    return [_row_to_dict(r) for r in conn.execute(sql, params)]


def find_script(conn, key: str | int) -> dict | None:
    key = str(key)
    row = conn.execute(
        "SELECT * FROM scripts WHERE part=? OR uuid=? OR id=?",
        (key, key, int(key) if key.isdigit() else -1),
    ).fetchone()
    return _row_to_dict(row) if row else None


def read_source(data_dir: str, rec: dict | None) -> str | None:
    if not rec or not rec.get("file_path"):
        return None
    path = os.path.join(data_dir, rec["file_path"])
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class Crawler:
    """TradingView 脚本爬虫门面。

    Parameters
    ----------
    data_dir
        数据根目录：源码在 ``<data_dir>/scripts/``，SQLite 在 ``<data_dir>/tv.db``。
    rate
        对同一 host 的**每秒请求数**上限（真正的礼貌闸门）。默认 2.0。
    concurrency
        并发线程数，默认 4。只影响 RTT 隐藏，不改变 ``rate``。
    cache_dir
        可选：HTTP 条件请求（ETag/304）缓存目录。**默认关闭** —— 列表页
        单页 ~500KB，落盘比省下的带宽贵；增量靠 DB 的 ``resume_max_age``。
    cookie / cookie_file
        仅在需要登录态时使用；默认匿名抓公开脚本。
    """

    def __init__(
        self,
        data_dir: str = "data",
        db_path: str | None = None,
        *,
        rate: float = 2.0,
        concurrency: int = 4,
        jitter: float = 0.3,
        timeout: float = 30.0,
        retries: int = 4,
        user_agent: str | None = None,
        cookie: str | None = None,
        cookie_file: str | None = None,
        proxy: str | None = None,
        cache_dir: str | None = None,
        delay: float | None = None,
    ) -> None:
        self.data_dir = data_dir
        self.db_path = db_path or os.path.join(data_dir, "tv.db")
        os.makedirs(data_dir, exist_ok=True)
        if cookie_file:
            cookie = load_cookie_file(cookie_file)
        if delay is not None and rate == 2.0:  # 兼容旧的 --delay 语义
            rate = 1.0 / delay if delay else 2.0
        self.rate = rate
        self.concurrency = max(1, int(concurrency))
        self._client = PoliteClient(
            rate=rate,
            jitter=jitter,
            timeout=timeout,
            retries=retries,
            user_agent=user_agent or DEFAULT_UA,
            cookie=cookie,
            proxy=proxy,
            concurrency=self.concurrency,
            cache_dir=cache_dir or "",
        )
        self.conn = store.open_db(self.db_path)
        self._cache_hits = 0

    # -- 生命周期 ----------------------------------------------------------
    def close(self) -> None:
        try:
            self.conn.close()
        finally:
            self._client.close()

    def __enter__(self) -> "Crawler":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # -- 网络：发现 --------------------------------------------------------
    def discover(
        self,
        type: str | None = "strategies",
        sort: str | None = "recent_extended",
        access: str | None = "open",
        start_page: int = 1,
        max_pages: int | None = None,
        resume_max_age: int = 6 * 3600,
        stop_when_known: bool = True,
        should_stop: Callable[[], bool] | None = None,
        on_event: Callable[[dict], None] | None = None,
    ) -> DiscoverResult:
        """翻页抓列表并写入索引。

        * ``resume_max_age``：该页 N 秒内抓过就跳过（连请求都不发）；
        * ``stop_when_known``：**该 feed 曾被完整抓过**的前提下，某页 0 新增
          即说明更早的也全在库，直接收工（日更增量从 229 页降到 2 页）。
        """
        import time as _time

        res = DiscoverResult()
        t0 = _time.time()

        def skip_page(page: int) -> bool:
            if resume_max_age <= 0:
                return False
            url = disc.page_url(page, type, sort, access)
            if store.page_fresh(self.conn, url, resume_max_age) is not None:
                res.pages_skipped += 1
                if on_event:
                    on_event({"stage": "discover", "page": page, "skipped": True})
                return True
            return False

        def on_page(page: int, feed: disc.Feed):
            url = disc.page_url(page, type, sort, access)
            inserted, updated = store.upsert_items(self.conn, feed.items)
            store.record_page(self.conn, url, page, type, sort, feed.total, len(feed.items))
            res.pages_done += 1
            res.added += inserted
            res.updated += updated
            res.total = feed.total
            res.pages = feed.pages
            if on_event:
                on_event(
                    {
                        "stage": "discover",
                        "page": page,
                        "pages": feed.pages,
                        "items": len(feed.items),
                        "new": inserted,
                        "updated": updated,
                        "total": feed.total,
                    }
                )
            if should_stop and should_stop():
                return False
            if (
                stop_when_known
                and inserted == 0
                and page > start_page
                and store.feed_completed(self.conn, type, sort, access)
            ):
                res.stopped_early = True
                return False
            return True

        try:
            disc.discover(
                self._client,
                script_type=type,
                sort=sort,
                access=access,
                start_page=start_page,
                max_pages=max_pages,
                on_page=on_page,
                workers=self.concurrency,
                skip_page=skip_page,
                known_total=store.latest_total(self.conn, type, sort),
            )
        except Exception as exc:  # 让 HTTP 层拿到结构化错误
            res.error = f"{exc.__class__.__name__}: {exc}"
        finally:
            res.requests = self._client.requests_made
            res.elapsed = round(_time.time() - t0, 1)
            if res.total == 0:  # 全部页都被跳过时，回填已知规模
                known = store.latest_total(self.conn, type, sort)
                if known:
                    import math as _math

                    res.total = known
                    res.pages = _math.ceil(known / 24)
            covered = res.pages_done + res.pages_skipped
            if res.total and res.pages and covered >= res.pages:
                store.mark_feed_complete(
                    self.conn, type, sort, access, res.total, res.pages
                )
        return res

    # -- 网络：源码（并发） ------------------------------------------------
    def _fetch_one(self, row) -> dict:
        """单条抓取：网络 + 解析 + 落盘。不碰 DB（DB 只由主线程写）。"""
        part = row["part"]
        try:
            r = src_mod.fetch_source(self._client, part, row["version"] or "1")
        except Exception as exc:
            return {"kind": "failed", "part": part, "name": row["name"],
                    "error": f"{type(exc).__name__}: {exc}"}

        if not r.ok:
            status = r.status if r.status in ("protected", "not_found") else "failed"
            return {"kind": status, "part": part, "name": row["name"], "error": r.error}

        meta = pine_parser.parse(r.source)
        meta_dict = {
            "pine_version": meta.version,
            "decl_type": meta.decl_type,
            "decl_name": meta.decl_name,
            "params": meta.params,
            "inputs": meta.inputs,
            "stats": meta.stats,
            "license": meta.license,
            "copyright": meta.copyright,
            "access": r.access,
        }
        path = store.save_source(self.data_dir, row, r.source, meta_dict)
        return {
            "kind": "fetched",
            "part": part,
            "name": row["name"],
            "meta": meta,
            "bytes": len(r.source),
            "file_path": os.path.relpath(path, self.data_dir),
        }

    def _apply_fetch(self, r: dict, res: FetchResult) -> dict:
        meta = r.get("meta")
        if r["kind"] == "fetched" and meta is not None:
            store.mark(
                self.conn,
                r["part"],
                status="fetched",
                error="",
                source_len=r["bytes"],
                pine_version=meta.version,
                decl_type=meta.decl_type,
                decl_name=meta.decl_name,
                is_strategy=int(meta.is_strategy),
                params_json=json.dumps(meta.params, ensure_ascii=False),
                stats_json=json.dumps(meta.stats),
                inputs=meta.inputs,
                file_path=r["file_path"],
            )
            res.ok += 1
            return {
                "part": r["part"],
                "name": r["name"],
                "status": "fetched",
                "decl_type": meta.decl_type,
                "pine_version": meta.version,
                "bytes": r["bytes"],
                "file_path": r["file_path"],
                "params": meta.params,
            }
        store.mark(self.conn, r["part"], status=r["kind"], error=(r.get("error") or "")[:300])
        if r["kind"] == "protected":
            res.protected += 1
        else:
            res.failed += 1
        return {"part": r["part"], "name": r["name"], "status": r["kind"],
                "error": r.get("error")}

    def fetch(
        self,
        limit: int = 50,
        where: str = "",
        concurrency: int | None = None,
        should_stop: Callable[[], bool] | None = None,
        on_event: Callable[[dict], None] | None = None,
    ) -> FetchResult:
        """按点赞降序回捞 Pine 源码（并发 + 按 host 限速 + 主线程写库）。"""
        import time as _time

        res = FetchResult()
        where = store.safe_where(where)          # 注入面前置校验，错误立刻抛给调用方
        rows = store.pending(self.conn, int(limit), where)
        total = len(rows)
        if not rows:
            return res
        t0 = _time.time()
        workers = max(1, min(concurrency or self.concurrency, total))
        idx = 0
        done = 0
        inflight: dict = {}

        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="tv-fetch") as ex:

            def pump() -> None:
                nonlocal idx
                while idx < total and len(inflight) < workers:
                    row = rows[idx]
                    idx += 1
                    inflight[ex.submit(self._fetch_one, row)] = row

            pump()
            while inflight:
                finished, _ = wait(list(inflight), return_when=FIRST_COMPLETED)
                for fut in finished:
                    row = inflight.pop(fut)
                    try:
                        r = fut.result()
                    except Exception as exc:  # 含 CancelledError
                        r = {"kind": "failed", "part": row["part"], "name": row["name"],
                             "error": f"{type(exc).__name__}: {exc}"}
                    done += 1
                    item = self._apply_fetch(r, res)
                    res.items.append(item)
                    if on_event:
                        on_event({"stage": "fetch", "done": done, "total": total, **item})
                    if done % 25 == 0:
                        self.conn.commit()
                if should_stop and should_stop():
                    res.cancelled = True
                    for fut in list(inflight):
                        fut.cancel()
                    should_stop = None  # 只取消一次
                if not res.cancelled:
                    pump()
        self.conn.commit()
        res.requests = self._client.requests_made
        res.elapsed = round(_time.time() - t0, 1)
        return res

    # -- 网络：详情增强（并发） --------------------------------------------
    def _enrich_one(self, row) -> dict:
        try:
            resp = self._client.get(row["url"])
            if resp.status != 200:
                return {"kind": "miss", "part": row["part"], "name": row["name"],
                        "error": f"HTTP {resp.status}"}
            info = disc.parse_script_page(resp.text)
        except Exception as exc:
            return {"kind": "miss", "part": row["part"], "name": row["name"],
                    "error": f"{type(exc).__name__}: {exc}"}
        if not info:
            return {"kind": "miss", "part": row["part"], "name": row["name"],
                    "error": "no ssrIdeaData"}
        return {"kind": "ok", "part": row["part"], "name": row["name"], "info": info,
                "likes": row["likes"], "views": row["views"], "comments": row["comments"]}

    def enrich(
        self,
        limit: int = 50,
        concurrency: int | None = None,
        should_stop: Callable[[], bool] | None = None,
        on_event: Callable[[dict], None] | None = None,
    ) -> EnrichResult:
        """回抓详情页，补 tags / 真实浏览量 / 更新条数（并发）。"""
        import time as _time

        res = EnrichResult()
        rows = self.conn.execute(
            "SELECT * FROM scripts WHERE enriched=0 AND status='fetched'"
            " ORDER BY likes DESC LIMIT ?",
            (int(limit),),
        ).fetchall()
        total = len(rows)
        if not rows:
            return res
        t0 = _time.time()
        workers = max(1, min(concurrency or self.concurrency, total))
        idx = 0
        done = 0
        inflight: dict = {}

        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="tv-enrich") as ex:

            def pump() -> None:
                nonlocal idx
                while idx < total and len(inflight) < workers:
                    row = rows[idx]
                    idx += 1
                    inflight[ex.submit(self._enrich_one, row)] = row

            pump()
            while inflight:
                finished, _ = wait(list(inflight), return_when=FIRST_COMPLETED)
                for fut in finished:
                    row = inflight.pop(fut)
                    try:
                        r = fut.result()
                    except Exception as exc:
                        r = {"kind": "miss", "part": row["part"], "name": row["name"],
                             "error": f"{type(exc).__name__}: {exc}"}
                    done += 1
                    if r["kind"] == "ok":
                        info = r["info"]
                        store.mark_enriched(
                            self.conn,
                            r["part"],
                            tags=info["tags"],
                            views_page=info["views"],
                            updates=info["updates"],
                            views=info["views"] or r["views"],
                            likes=info["likes"] or r["likes"],
                            comments=info["comments"] or r["comments"],
                        )
                        res.ok += 1
                        res.items.append({"part": r["part"], "name": r["name"],
                                          "views": info["views"], "tags": info["tags"]})
                        if on_event:
                            on_event({"stage": "enrich", "done": done, "total": total,
                                      "status": "ok", "name": r["name"],
                                      "views": info["views"], "tags": info["tags"]})
                    else:
                        store.mark_enriched(self.conn, r["part"], enriched=1)
                        res.miss += 1
                        if on_event:
                            on_event({"stage": "enrich", "done": done, "total": total,
                                      "status": "miss", "name": r["name"]})
                    if done % 25 == 0:
                        self.conn.commit()
                if should_stop and should_stop():
                    res.cancelled = True
                    for fut in list(inflight):
                        fut.cancel()
                    should_stop = None
                if not res.cancelled:
                    pump()
        self.conn.commit()
        res.requests = self._client.requests_made
        res.elapsed = round(_time.time() - t0, 1)
        return res

    # -- 本地查询 ----------------------------------------------------------
    def list_scripts(self, **kwargs) -> list[dict]:
        """列脚本。支持 strategy_only / min_likes / script_type / status / with_source /
        order_by(likes|recent|views|name) / limit / offset。"""
        return query_scripts(self.conn, **kwargs)

    def search(self, query: str, strategy_only: bool = False, limit: int = 50) -> list[dict]:
        """按名称/描述/tags/作者模糊搜索（本地库，不联网）。"""
        return search_scripts(self.conn, query, strategy_only=strategy_only, limit=limit)

    def get(self, key: str | int) -> dict | None:
        """按 uuid / part / id 取单条记录（含解析后的 params/stats）。"""
        return find_script(self.conn, key)

    def source(self, key: str | int) -> str | None:
        """取已落盘的 Pine 源码文本。"""
        return read_source(self.data_dir, self.get(key))

    def stats(self) -> dict:
        return store.stats(self.conn)

    def export(
        self,
        format: str = "jsonl,csv",
        strategy_only: bool = False,
        min_likes: int = 0,
        script_type: str | None = None,
    ) -> dict:
        """导出 jsonl / csv，返回 {格式: 路径, count: N}。"""
        rows = self._select_all(
            strategy_only=strategy_only,
            min_likes=min_likes,
            script_type=script_type,
        )
        os.makedirs(self.data_dir, exist_ok=True)
        out: dict = {}
        if "jsonl" in format:
            path = os.path.join(self.data_dir, "scripts.jsonl")
            with open(path, "w", encoding="utf-8") as fh:
                for d in rows:
                    fh.write(json.dumps(d, ensure_ascii=False) + "\n")
            out["jsonl"] = path
        if "csv" in format:
            import csv as _csv

            path = os.path.join(self.data_dir, "scripts.csv")
            cols = [
                "uuid", "id", "name", "author", "decl_type", "decl_name", "is_strategy",
                "pine_version", "script_type", "likes", "views", "comments", "inputs",
                "source_len", "symbol", "exchange", "tags", "created_at", "file_path", "url",
            ]
            with open(path, "w", encoding="utf-8", newline="") as fh:
                w = _csv.writer(fh)
                w.writerow(cols)
                for d in rows:
                    w.writerow([d.get(c, "") for c in cols])
            out["csv"] = path
        out["count"] = len(rows)
        return out

    def _select_all(self, **kw) -> list[dict]:
        return query_scripts(self.conn, with_source=True, limit=10_000_000, **kw)
