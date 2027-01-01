"""只读打开爬虫的 SQLite（避免 validate 改动 tv.db 的 schema）。"""

from __future__ import annotations

import os
import sqlite3

from tvscrape import store as tvstore


def open_scripts_db(data_dir: str = "data") -> sqlite3.Connection:
    path = os.path.join(data_dir, "tv.db")
    if not os.path.exists(path):
        raise FileNotFoundError(f"{path} 不存在，先跑 tv_crawl.py discover/fetch")
    conn, _ = tvstore.open_db(path), None  # noqa: F841  (open_db 负责 schema/迁移)
    return conn
