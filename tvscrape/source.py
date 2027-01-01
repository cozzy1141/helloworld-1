"""源码层：通过 pine-facade 拉取 Pine Script 原文。

`GET https://pine-facade.tradingview.com/pine-facade/get/{scriptIdPart}/{version}/`

* 无需登录即可取 ``scriptAccess == "open_no_auth"`` 的公开脚本（站上标注
  OPEN-SOURCE SCRIPT 的那批）；
* 保护 / 私有脚本返回的 source 为空或 404，这里统一标记为 ``protected``；
* 版本号来自列表 feed 的 ``version`` 字段，缺失时回退到 ``1``（或试 1..N）。
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from urllib.parse import quote

log = logging.getLogger("tv.source")

PINE_URL = "https://pine-facade.tradingview.com/pine-facade"

# 这些 access 值视为可匿名取源码
OPEN_ACCESS = {"open_no_auth", "open", "open_source"}


@dataclass
class ScriptSource:
    ok: bool
    status: str  # ok | protected | not_found | error
    source: str = ""
    access: str = ""
    kind: str = ""
    is_price_study: bool = False
    version: str = ""
    script_name: str = ""
    created: str = ""
    updated: str = ""
    stats: dict | None = None
    error: str = ""

    @property
    def lines(self) -> int:
        return self.source.count("\n") + 1 if self.source else 0


def source_url(part: str, version: str | int = "1") -> str:
    return f"{PINE_URL}/get/{quote(part, safe='')}/{version}/"


def fetch_source(client, part: str, version: str | int = "1") -> ScriptSource:
    url = source_url(part, version)
    try:
        resp = client.get(url, headers={"Referer": "https://www.tradingview.com/"})
    except Exception as exc:  # 传输层
        return ScriptSource(ok=False, status="error", error=f"{type(exc).__name__}: {exc}")

    if resp.status == 404:
        return ScriptSource(ok=False, status="not_found", error="404")
    if resp.status in (401, 403):
        # 非公开脚本（access=2/3）：pine-facade 拒绝匿名取码
        return ScriptSource(ok=False, status="protected", error=f"HTTP {resp.status}")
    if resp.status != 200:
        return ScriptSource(ok=False, status="error", error=f"HTTP {resp.status}")

    body = resp.text.strip()
    if not body or body == '"Not found"':
        return ScriptSource(ok=False, status="not_found", error="empty body")

    try:
        data = json.loads(body)
    except json.JSONDecodeError:
        return ScriptSource(ok=False, status="error", error="non-json response")

    if not isinstance(data, dict):
        return ScriptSource(ok=False, status="error", error="unexpected payload")

    src = data.get("source") or ""
    access = data.get("scriptAccess") or data.get("access") or ""
    extra = data.get("extra") or {}
    if not src:
        return ScriptSource(
            ok=False,
            status="protected",
            access=str(access),
            script_name=data.get("scriptName") or "",
            error="source empty (protected / closed-source)",
        )

    return ScriptSource(
        ok=True,
        status="ok",
        source=src,
        access=str(access),
        kind=str(extra.get("kind") or ""),
        is_price_study=bool(extra.get("is_price_study")),
        version=str(data.get("version") or version),
        script_name=data.get("scriptName") or "",
        created=data.get("created") or "",
        updated=data.get("updated") or "",
        stats=extra.get("stats") or {},
    )
