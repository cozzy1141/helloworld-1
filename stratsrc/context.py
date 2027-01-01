"""抓取上下文：把"网络 + 落库 + 限流 + 计数"四件事收在一处，sources 只管解析。"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass, field
from typing import Callable

from .model import Row
from .store import Store

log = logging.getLogger("stratsrc.ctx")

_SLUG = re.compile(r"[^a-zA-Z0-9._-]+")


def safe_name(text: str, maxlen: int = 80) -> str:
    return _SLUG.sub("-", text or "").strip("-")[:maxlen] or "unnamed"


@dataclass
class CrawlContext:
    client: object                      # tvscrape.net.PoliteClient（复用其限速/重试）
    store: Store
    data_dir: str = "data"
    limit: int = 0                      # 0 = 不限
    max_pages: int = 0                  # 0 = 由 source 自己决定
    download: bool = True               # 是否把源码落盘
    on_event: Callable[[dict], None] | None = None

    seen: int = 0
    new: int = 0
    updated: int = 0
    with_source: int = 0
    _by_site: dict[str, int] = field(default_factory=dict)

    # -- 落盘 ----------------------------------------------------------
    def blob_dir(self, site: str) -> str:
        path = os.path.join(self.data_dir, "strat_src", site)
        os.makedirs(path, exist_ok=True)
        return path

    def save_blob(self, site: str, sid: str | int, text: str, ext: str = "txt") -> str:
        if not self.download or not text:
            return ""
        path = os.path.join(self.blob_dir(site), f"{safe_name(str(sid))}.{ext}")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        return path

    # -- 计数 ----------------------------------------------------------
    def should_stop(self) -> bool:
        return bool(self.limit) and self.seen >= self.limit

    def emit(self, stage: str, **payload) -> None:
        if self.on_event:
            self.on_event({"stage": stage, **payload})

    def save(self, row: Row) -> str:
        """写库并计数；返回 ``new`` / ``updated``。"""
        self.seen += 1
        status = self.store.upsert(row)
        if status == "new":
            self.new += 1
        else:
            self.updated += 1
        if row.has_source:
            self.with_source += 1
        self._by_site[row.source_site] = self._by_site.get(row.source_site, 0) + 1
        self.emit(
            "row",
            site=row.source_site,
            id=row.source_id,
            title=row.title[:60],
            lang=row.lang,
            kind=row.decl_kind,
            has_source=row.has_source,
            status=status,
        )
        return status
