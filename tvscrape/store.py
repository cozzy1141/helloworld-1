"""存储层：SQLite 索引 + 磁盘 Pine 文件。

* ``scripts`` 表是主索引，一行一个脚本，带抓取状态机
  （new → fetched / protected / failed），支持断点续跑；
* ``pages`` 表记录列表页抓取进度，避免重复翻页；
* 源码落盘 ``data/scripts/<type>/<uuid>-<slug>.pine``，同名附 .json 元数据。
"""

from __future__ import annotations

import json
import re
import os
import sqlite3
import time
from datetime import datetime, timezone
from typing import Iterable

SCHEMA = """
CREATE TABLE IF NOT EXISTS pages (
    url         TEXT PRIMARY KEY,
    page        INTEGER,
    script_type TEXT,
    sort        TEXT,
    total       INTEGER,
    n_items     INTEGER,
    fetched_at  TEXT
);

CREATE TABLE IF NOT EXISTS feeds (
    script_type TEXT,
    sort        TEXT,
    access      TEXT,
    total       INTEGER,
    last_page   INTEGER,
    completed_at TEXT,
    PRIMARY KEY (script_type, sort, access)
);

CREATE TABLE IF NOT EXISTS scripts (
    id           INTEGER PRIMARY KEY,
    uuid         TEXT,
    part         TEXT UNIQUE,
    version      TEXT,
    name         TEXT,
    author       TEXT,
    url          TEXT,
    script_type  TEXT,
    access       INTEGER,
    likes        INTEGER,
    views        INTEGER,
    comments     INTEGER,
    created_at   TEXT,
    symbol       TEXT,
    exchange     TEXT,
    is_picked    INTEGER,
    description  TEXT,
    -- 源码与解析结果
    status       TEXT DEFAULT 'new',      -- new|fetched|protected|not_found|failed
    error        TEXT,
    source_len   INTEGER,
    pine_version INTEGER,
    decl_type    TEXT,
    decl_name    TEXT,
    is_strategy  INTEGER,
    params_json  TEXT,
    stats_json   TEXT,
    inputs       INTEGER,
    file_path    TEXT,
    fetched_at   TEXT,
    updated_at   TEXT,
    -- 详情页补充字段（enrich 阶段）
    tags         TEXT,
    views_page   INTEGER,
    updates      INTEGER,
    enriched     INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_scripts_status ON scripts(status);
CREATE INDEX IF NOT EXISTS idx_scripts_strategy ON scripts(is_strategy);
CREATE INDEX IF NOT EXISTS idx_scripts_likes ON scripts(likes DESC);
CREATE INDEX IF NOT EXISTS idx_scripts_type ON scripts(script_type);
"""

MIGRATIONS = {
    "tags": "TEXT",
    "views_page": "INTEGER",
    "updates": "INTEGER",
    "enriched": "INTEGER DEFAULT 0",
}


def open_db(path: str) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    conn = sqlite3.connect(path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(SCHEMA)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(scripts)")}
    for col, decl in MIGRATIONS.items():
        if col not in cols:
            conn.execute(f"ALTER TABLE scripts ADD COLUMN {col} {decl}")
    conn.commit()
    return conn


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def upsert_items(conn: sqlite3.Connection, items: Iterable) -> tuple[int, int]:
    """插入/更新列表 feed 抓到的条目，不动已有源码字段。返回 (新增, 更新)。"""
    items = list(items)
    parts = [it.part for it in items]
    known: set[str] = set()
    if parts:
        chunk = 500
        for i in range(0, len(parts), chunk):
            piece = parts[i : i + chunk]
            q = "SELECT part FROM scripts WHERE part IN (%s)" % ",".join("?" * len(piece))
            known.update(r[0] for r in conn.execute(q, piece))
    inserted = sum(1 for p in parts if p not in known)
    cur = conn.cursor()
    for it in items:
        cur.execute(
            """
            INSERT INTO scripts (id, uuid, part, version, name, author, url,
                script_type, access, likes, views, comments, created_at,
                symbol, exchange, is_picked, description, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(part) DO UPDATE SET
                version=excluded.version,
                likes=excluded.likes,
                views=excluded.views,
                comments=excluded.comments,
                name=excluded.name,
                url=excluded.url,
                updated_at=excluded.updated_at
            """,
            (
                it.id,
                it.uuid,
                it.part,
                it.version,
                it.name,
                it.author,
                it.url,
                it.script_type,
                it.access,
                it.likes,
                it.views,
                it.comments,
                it.created_at,
                it.symbol,
                it.exchange,
                int(it.is_picked),
                it.description,
                _now(),
            ),
        )
    conn.commit()
    return inserted, len(items) - inserted


def page_fresh(conn, url: str, max_age_seconds: int) -> int | None:
    """该列表页若在 max_age 内抓过，返回当时抓到的条目数，否则 None。"""
    row = conn.execute("SELECT n_items, fetched_at FROM pages WHERE url=?", (url,)).fetchone()
    if not row or not row["fetched_at"]:
        return None
    try:
        # 以前用 strptime(fetched_at[:19])：把带时区的 "…T12:00:00+08:00" 当成本地时间，
        # 在 UTC 机器上「6 小时新鲜度」会变成 14 小时。fromisoformat 认偏移量。
        dt = datetime.fromisoformat(str(row["fetched_at"]).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        ts = dt.timestamp()
    except (ValueError, TypeError):
        return None
    if time.time() - ts <= max_age_seconds:
        return int(row["n_items"] or 0)
    return None


def mark_feed_complete(conn, script_type, sort, access, total, last_page) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO feeds (script_type,sort,access,total,last_page,completed_at)"
        " VALUES (?,?,?,?,?,?)",
        (script_type, sort, access, total, last_page, _now()),
    )
    conn.commit()


def feed_completed(conn, script_type, sort, access) -> bool:
    row = conn.execute(
        "SELECT completed_at FROM feeds WHERE script_type IS ? AND sort IS ? AND access IS ?",
        (script_type, sort, access),
    ).fetchone()
    return bool(row and row["completed_at"])


def latest_total(conn, script_type, sort) -> int | None:
    """最近一次抓取该 (type,sort) 组合时服务端报告的 total，用于离线推算末页。"""
    row = conn.execute(
        "SELECT total FROM pages WHERE script_type IS ? AND sort IS ? AND total > 0"
        " ORDER BY fetched_at DESC LIMIT 1",
        (script_type, sort),
    ).fetchone()
    return int(row["total"]) if row else None


def record_page(conn, url: str, page: int, script_type, sort, total, n_items) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO pages (url,page,script_type,sort,total,n_items,fetched_at)"
        " VALUES (?,?,?,?,?,?,?)",
        (url, page, script_type, sort, total, n_items, _now()),
    )
    conn.commit()


WHERE_COLUMNS = {
    "id", "uuid", "part", "version", "name", "author", "url", "script_type", "access",
    "likes", "views", "comments", "created_at", "symbol", "exchange", "is_picked",
    "description", "updated_at", "status", "source_len", "decl_type", "decl_name",
    "is_strategy", "file_path", "tags", "views_page", "updates", "enriched",
}
_WHERE_TOKEN = re.compile(
    r"[A-Za-z_][A-Za-z0-9_]*|\d+\.?\d*|>=|<=|!=|<>|=|>|<|\(|\)|,|\s+")
_WHERE_KEYWORDS = {"and", "or", "not", "is", "null", "in", "between", "like"}


def safe_where(where: str) -> str:
    """把 ``where`` 限定成「列名 + 比较符 + 数字」的白名单表达式。

    `where` 会被直接拼进 SQL，属于外部输入（HTTP 请求体 / SDK 参数）。
    只允许列名、数字、比较符、括号、逗号和 AND/OR/NOT 之类的关键字：
    出现引号、分号、注释（``--``）、子查询一律拒绝。需要字符串匹配的调用方
    请改用结构化参数，不要在这里传裸 SQL。
    """
    if not where or not where.strip():
        return ""
    tokens = _WHERE_TOKEN.findall(where)
    if "".join(tokens) != where:
        raise ValueError(f"where 里出现了不允许的字符：{where!r}")
    for tok in tokens:
        t = tok.strip()
        if not t or not t[0].isalpha():
            continue
        low = t.lower()
        if low in _WHERE_KEYWORDS:
            continue
        if t not in WHERE_COLUMNS:
            raise ValueError(f"where 里的未知列：{t!r}（可用列见 store.WHERE_COLUMNS）")
    return where


def pending(conn, limit: int, where: str = "", params: tuple = ()) -> list[sqlite3.Row]:
    q = "SELECT * FROM scripts WHERE status IN ('new','failed')"
    where = safe_where(where)
    if where:
        q += f" AND ({where})"
    q += " ORDER BY likes DESC, id DESC LIMIT ?"
    return conn.execute(q, (*params, limit)).fetchall()


def mark(conn, part: str, **fields) -> None:
    fields["fetched_at"] = _now()
    cols = ", ".join(f"{k}=?" for k in fields)
    conn.execute(
        f"UPDATE scripts SET {cols} WHERE part=?", (*fields.values(), part)
    )


def mark_enriched(conn, part: str, **fields) -> None:
    fields["enriched"] = 1
    cols = ", ".join(f"{k}=?" for k in fields)
    conn.execute(f"UPDATE scripts SET {cols} WHERE part=?", (*fields.values(), part))


def stats(conn) -> dict:
    row = conn.execute(
        "SELECT COUNT(*) n,"
        " COALESCE(SUM(status='fetched'),0) fetched,"
        " COALESCE(SUM(status='protected'),0) protected,"
        " COALESCE(SUM(status='failed'),0) failed,"
        " COALESCE(SUM(status='not_found'),0) not_found,"
        " COALESCE(SUM(status='new'),0) pending,"
        " COALESCE(SUM(COALESCE(is_strategy,0)=1),0) strategies FROM scripts"
    ).fetchone()
    out = dict(row)
    out["prot"] = out.pop("protected")
    out["with_source"] = conn.execute(
        "SELECT COUNT(*) c FROM scripts WHERE source_len > 0"
    ).fetchone()["c"]
    out["enriched"] = conn.execute(
        "SELECT COUNT(*) c FROM scripts WHERE enriched=1"
    ).fetchone()["c"]
    return out


def save_source(root: str, row, source: str, meta: dict) -> str:
    """把源码与元数据落盘，返回相对路径。"""
    from .pine import slugify

    sub = os.path.join(root, "scripts", (row["decl_type"] or row["script_type"] or "other"))
    os.makedirs(sub, exist_ok=True)
    base = f"{row['uuid']}-{slugify(row['name'])}"
    path = os.path.join(sub, base + ".pine")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(source)
    meta_path = os.path.join(sub, base + ".json")
    payload = {
        "id": row["id"],
        "uuid": row["uuid"],
        "name": row["name"],
        "author": row["author"],
        "url": row["url"],
        "created_at": row["created_at"],
        "likes": row["likes"],
        "views": row["views"],
        **meta,
    }
    with open(meta_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1)
    return path
