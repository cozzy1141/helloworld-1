"""SQLite 索引：``strategies`` 主表 + ``pages`` 翻页进度 + ``runs`` 审计。

设计要点
--------
* 主键 ``(source_site, source_id)`` —— 站内 ID 才稳定，URL 会变（slug 改、跳转加参数）。
* ``has_source`` 是独立列：名录/摘要类来源（Papers With Backtest）照样入库，
  但下游 ``WHERE has_source=1`` 就能把它们干净地筛掉。
* ``upsert`` 返回 ``new`` / ``updated``，增量爬取靠它计数，不靠再查一遍。
* 单写者模型：调用方在单线程里写库（网络并发在 sources 里，不在 store 里）。
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from typing import Any, Iterable, Iterator

from .model import Row, now_utc

SCHEMA = """
CREATE TABLE IF NOT EXISTS strategies (
    source_site TEXT NOT NULL,
    source_id   TEXT NOT NULL,
    url         TEXT,
    title       TEXT,
    author      TEXT,
    lang        TEXT,
    decl_kind   TEXT,
    decl_line   TEXT,
    kind_hint   TEXT,
    has_source  INTEGER DEFAULT 0,
    access      TEXT DEFAULT 'public',
    blob_path   TEXT,
    http_status INTEGER DEFAULT 0,
    notes       TEXT,
    fetched_at  TEXT,
    PRIMARY KEY (source_site, source_id)
);
CREATE INDEX IF NOT EXISTS idx_strat_source ON strategies(source_site, has_source);
CREATE INDEX IF NOT EXISTS idx_strat_kind   ON strategies(decl_kind);

CREATE TABLE IF NOT EXISTS pages (
    url         TEXT PRIMARY KEY,
    source_site TEXT,
    page        INTEGER,
    n_items     INTEGER,
    fetched_at  TEXT
);

CREATE TABLE IF NOT EXISTS runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    source_site TEXT,
    started_at  TEXT,
    finished_at TEXT,
    n_seen      INTEGER,
    n_new       INTEGER,
    n_source    INTEGER,
    notes       TEXT
);
"""

FIELDS = (
    "source_site", "source_id", "url", "title", "author", "lang",
    "decl_kind", "decl_line", "kind_hint", "has_source", "access",
    "blob_path", "http_status", "notes", "fetched_at",
)


class Store:
    def __init__(self, path: str) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.path = path
        self.conn = sqlite3.connect(path)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    # -- 生命周期 ------------------------------------------------------
    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> "Store":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # -- 写 ------------------------------------------------------------
    def upsert(self, row: Row) -> str:
        cur = self.conn.execute(
            "SELECT 1 FROM strategies WHERE source_site=? AND source_id=?",
            (row.source_site, row.source_id),
        )
        exists = cur.fetchone() is not None
        values = [getattr(row, f) for f in FIELDS]
        self.conn.execute(
            f"INSERT OR REPLACE INTO strategies ({','.join(FIELDS)}) "
            f"VALUES ({','.join('?' * len(FIELDS))})",
            values,
        )
        self.conn.commit()
        return "updated" if exists else "new"

    def upsert_many(self, rows: Iterable[Row]) -> tuple[int, int]:
        new = upd = 0
        for r in rows:
            if self.upsert(r) == "new":
                new += 1
            else:
                upd += 1
        return new, upd

    def exists(self, source_site: str, source_id: str | int) -> bool:
        cur = self.conn.execute(
            "SELECT 1 FROM strategies WHERE source_site=? AND source_id=?",
            (source_site, str(source_id)),
        )
        return cur.fetchone() is not None

    def get_row(self, source_site: str, source_id: str | int) -> sqlite3.Row | None:
        cur = self.conn.execute(
            "SELECT * FROM strategies WHERE source_site=? AND source_id=?",
            (source_site, str(source_id)),
        )
        return cur.fetchone()

    def mark_page(self, url: str, source_site: str, page: int, n_items: int) -> None:
        self.conn.execute(
            "INSERT OR REPLACE INTO pages (url, source_site, page, n_items, fetched_at) "
            "VALUES (?,?,?,?,?)",
            (url, source_site, page, n_items, now_utc()),
        )
        self.conn.commit()

    def page_age(self, url: str) -> float | None:
        """列表页上次抓取距今秒数；没抓过返回 ``None``。"""
        cur = self.conn.execute("SELECT fetched_at FROM pages WHERE url=?", (url,))
        row = cur.fetchone()
        if not row or not row["fetched_at"]:
            return None
        try:
            ts = time.mktime(time.strptime(row["fetched_at"], "%Y-%m-%dT%H:%M:%SZ"))
        except ValueError:
            return None
        return max(0.0, time.time() - ts)

    def start_run(self, source_site: str) -> int:
        cur = self.conn.execute(
            "INSERT INTO runs (source_site, started_at) VALUES (?,?)",
            (source_site, now_utc()),
        )
        self.conn.commit()
        return int(cur.lastrowid or 0)

    def finish_run(
        self, run_id: int, *, seen: int, new: int, with_source: int, notes: str = ""
    ) -> None:
        self.conn.execute(
            "UPDATE runs SET finished_at=?, n_seen=?, n_new=?, n_source=?, notes=? WHERE id=?",
            (now_utc(), seen, new, with_source, notes, run_id),
        )
        self.conn.commit()

    # -- 读 ------------------------------------------------------------
    def counts(self) -> list[sqlite3.Row]:
        return list(
            self.conn.execute(
                "SELECT source_site, COUNT(*) AS n, SUM(has_source) AS n_src, "
                "COUNT(DISTINCT decl_kind) AS kinds "
                "FROM strategies GROUP BY source_site ORDER BY n DESC"
            )
        )

    def iter_rows(
        self, source_site: str | None = None, *, only_source: bool = False
    ) -> Iterator[sqlite3.Row]:
        where, params = [], []
        if source_site:
            where.append("source_site=?")
            params.append(source_site)
        if only_source:
            where.append("has_source=1")
        sql = "SELECT * FROM strategies"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY source_site, source_id"
        yield from self.conn.execute(sql, params)

    def stats(self) -> dict[str, Any]:
        total = self.conn.execute("SELECT COUNT(*) c, SUM(has_source) s FROM strategies").fetchone()
        by_kind = {
            r["decl_kind"]: r["c"]
            for r in self.conn.execute(
                "SELECT decl_kind, COUNT(*) c FROM strategies GROUP BY decl_kind ORDER BY c DESC"
            )
        }
        return {
            "total": total["c"] or 0,
            "with_source": total["s"] or 0,
            "by_kind": by_kind,
            "by_site": [dict(r) for r in self.counts()],
        }

    def export_jsonl(self, path: str, *, only_source: bool = False) -> int:
        n = 0
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            for row in self.iter_rows(only_source=only_source):
                fh.write(json.dumps(dict(row), ensure_ascii=False) + "\n")
                n += 1
        return n
