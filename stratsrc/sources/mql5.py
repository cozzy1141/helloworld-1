"""MQL5 Code Base —— 顺序 ID + 匿名直下源文件。

实测（2026-11-20）
-----------------
* 列表：``https://www.mql5.com/en/code/mt5``，第 2 页起 ``/en/code/mt5/page2``（200）；
* 条目：``/en/code/<id>``，**ID 纯数字递增**（实测已到 79805）；
* 直下：``/en/code/download/<id>/<FileName>.mq5`` → 200 + ``application/octet-stream``（实测 3002 字节真实源码），
  整包 ``/en/code/download/<id>.zip``；
* 条目页**不含代码**（``<pre>`` 数 = 0），所以 ``has_source`` 表示"正文已在手上"，
  单纯看到下载链接不算 —— 下载失败就置 0，留 ``access=public`` + 重试。

策略上默认下载（单文件通常几 KB），因为不下载就无法分类 —— 只有拿到正文才谈得上 ``decl_kind``。
"""

from __future__ import annotations

import re
import shutil
import subprocess
import threading
import time
from html import unescape
from typing import Iterable

from ..context import CrawlContext
from ..model import Row

NAME = "mql5"
BASE = "https://www.mql5.com"
LIST = f"{BASE}/en/code/mt5"
MAX_BYTES = 512 * 1024

# MQL5 的 403 不是"站点挂了"，是**两条独立指纹**（2026-11-20 逐项实测）：
#   ① 压缩头：``Accept-Encoding: gzip|identity|br`` 任意值 → 403；不带 → 200。
#   ② TLS 指纹：Python ssl（httpx / urllib / http.client）即便**不带**任何压缩头，
#      也仍然 403；curl（OpenSSL）不带压缩头则 200。
# 于是可选方案只剩"用 curl 发、且不发压缩头"。这比伪造 JA3 干净，也不必上 curl_cffi
# （后者会自动加 Accept-Encoding，照样 403）。
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
# 站点容忍度：真正的门槛是"新条目页 30s 一条"（见下面 ITEM_GAP 注释），
# 所以这里把通用 host 限速压到 0.2 req/s；item 间隔由 _Gate 单独保证。
SUGGESTED_RATE = 0.2

CURL = shutil.which("curl")


class CurlResponse:
    url: str
    status: int
    text: str

    def __init__(self, url: str, status: int, text: str) -> None:
        self.url, self.status, self.text = url, status, text


def _curl_get(url: str, timeout: float = 30.0) -> CurlResponse:
    """用系统 curl 取页面：不发 Accept-Encoding、http1.1、浏览器 UA。"""
    if not CURL:
        raise RuntimeError("mql5 需要系统 curl（Python TLS 指纹会被 403）")
    out = subprocess.run(
        [CURL, "-sS", "-L", "--http1.1", "--max-time", str(int(timeout)),
         "-A", UA, "-H", "Accept: */*",
         "-w", "\n__STATUS__%{http_code}", url],
        capture_output=True, timeout=timeout + 10,
    )
    raw = out.stdout.decode("utf-8", "replace")
    body, _, status = raw.rpartition("\n__STATUS__")
    code = int(status.strip() or 0) if status else 0
    if not status:                      # curl 失败时没有 status 段
        body, code = raw, 0
    return CurlResponse(url, code, body)


RETRY_STATUS = {403, 429, 500, 502, 503, 504}

# 站点真实容忍度（2026-11-20 实测，同一台机器、同一 UA、只改了间隔）：
#   * 15s 一条新条目 → 全部 403；
#   * 45s 一条新条目 → 200 正常；
#   * 而**下过一次**的条目基本不再 403（像是进了负缓存/白名单）。
# 结论：403 是"新 URL 速率"门，不是 IP 封禁，也不是权限。
# 于是给出分级节流：条目页 30s 一条（爬得慢但不封），下载/列表宽松一点。
ITEM_GAP = 30.0      # 新条目页最小间隔（秒）
DL_GAP = 5.0         # 下载/列表页最小间隔（秒）
# 连续这么多条不可达就收手：此时不是"某几条坏了"，而是本轮配额真的用完了。
MAX_BLOCKED_STREAK = 3

_gate_lock = threading.Lock()
_last_hit = {"item": 0.0, "other": 0.0}


class _Gate:
    """按 URL 类别做"距离上一发已过多久"的闸门；不是令牌桶，而是一条硬间隔。"""

    def __init__(self, kind: str, gap: float) -> None:
        self.kind, self.gap = kind, gap

    def __enter__(self) -> "_Gate":
        with _gate_lock:
            wait = _last_hit[self.kind] + self.gap - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            _last_hit[self.kind] = time.monotonic()
        return self

    def __exit__(self, *exc) -> None:
        return None


_ITEM_URL = re.compile(r"/en/code/\d+$")


def get(ctx: CrawlContext, url: str, *, tries: int = 2) -> CurlResponse:
    """统一出口：先过"新 URL 硬间隔"，再过 host 限速器，最后交 curl；403 退避重试。

    重试不等于硬刷：两次重试之间也各自要过一遍闸门，所以就算是真 403，
    节奏也是 30s/次，不会把惩罚窗口越拉越长。
    """
    limiter = getattr(ctx.client, "limiter", None)
    is_item = bool(_ITEM_URL.search(url))
    resp = CurlResponse(url, 0, "")
    for attempt in range(1, tries + 1):
        with (_Gate("item", ITEM_GAP) if is_item else _Gate("other", DL_GAP)):
            if limiter is not None:
                limiter.acquire("www.mql5.com")
            resp = _curl_get(url)
        if resp.status not in RETRY_STATUS:
            return resp
    return resp

_ITEM = re.compile(r'href="/en/code/(\d+)"')
_TITLE = re.compile(r"<title>(.*?)</title>", re.S | re.I)
_DL = re.compile(r'href="(/en/code/download/(\d+)/[^"]+\.(?:mq[45h]|ex[45]|zip))"', re.I)


def parse_list(html: str) -> list[str]:
    """列表页 → 去重保序的站点 ID 列表。"""
    seen: dict[str, None] = {}
    for sid in _ITEM.findall(html or ""):
        seen.setdefault(sid, None)
    return list(seen)


def parse_item(html: str, sid: str) -> dict[str, str]:
    """条目页 → ``{title, dl_path, dl_name}``。页面无代码，只有下载链接。"""
    title = author = ""
    m = _TITLE.search(html or "")
    if m:
        # 形如：Free download of the 'Spectar Lot Size From Stop and Daily Loss Room'
        #       script by 'pveliki' for MetaTrader 5 in the MQL5 Code Base, 2026.11.20
        raw = unescape(m.group(1)).strip()
        q = re.search(r"the ['\"\u2018\u2019](.+?)['\"\u2018\u2019]", raw)
        title = (q.group(1) if q else raw).strip()
        a = re.search(r"\bby ['\"\u2018\u2019](.+?)['\"\u2018\u2019]", raw)
        author = a.group(1).strip() if a else ""
    dl_path = dl_name = ""
    for path, did in _DL.findall(html or ""):
        if did == sid and not path.endswith(".zip"):
            dl_path, dl_name = path, path.rsplit("/", 1)[-1]
            break
    return {"title": title, "author": author, "dl_path": dl_path, "dl_name": dl_name}


def rows_from_item(html: str, sid: str, code: str = "") -> Row:
    meta = parse_item(html, sid)
    notes = []
    if not meta["dl_path"]:
        notes.append("条目页无 .mq4/.mq5 下载链接（可能需登录）")
    if code:
        row = Row.from_code(
            source_site=NAME,
            source_id=sid,
            url=f"{BASE}/en/code/{sid}",
            title=meta["title"],
            author=meta["author"],
            code=code,
            forced_lang="mql",
            notes="; ".join(notes),
        )
    else:
        row = Row(
            source_site=NAME,
            source_id=sid,
            url=f"{BASE}/en/code/{sid}",
            title=meta["title"],
            author=meta["author"],
            lang="mql" if re.search(r"\.(?:mq[45]|ex[45])$", meta["dl_name"], re.I) else "",
            # has_source 的语义是「正文已在手上」，不是「站点上有」：
            # 下载失败就置 0 并在下轮重试，别让下游以为拿到了空壳。
            has_source=0,
            access="public" if meta["dl_path"] else "login",
            notes="; ".join(notes) or "有下载链接但未取到源码（下轮重试）",
        )
    row.blob_path = ""
    return row


def fetch_source(ctx: CrawlContext, sid: str, dl_path: str) -> str:
    """下载单个源码文件（体积上限保护；超限当作拿不到）。"""
    if not dl_path:
        return ""
    try:
        resp = get(ctx, BASE + dl_path)
    except Exception as exc:  # noqa: BLE001 —— 单条失败不该中断整轮
        ctx.emit("warn", id=sid, msg=f"download failed: {exc}")
        return ""
    if resp.status != 200:
        ctx.emit("warn", id=sid, msg=f"download HTTP {resp.status}")
        return ""
    text = resp.text or ""
    if len(text.encode("utf-8", "ignore")) > MAX_BYTES:
        ctx.emit("warn", id=sid, msg="download too large, skipped")
        return ""
    return text


def crawl(ctx: CrawlContext, *, pages: int | None = None) -> dict[str, int]:
    max_pages = ctx.max_pages or pages or 1
    page = 1
    while not ctx.should_stop() and page <= max_pages:
        url = LIST if page == 1 else f"{LIST}/page{page}"
        resp = get(ctx, url)
        if resp.status != 200:
            ctx.emit("page_stop", page=page, status=resp.status)
            break
        ids = parse_list(resp.text)
        if not ids:
            break
        ctx.store.mark_page(url, NAME, page, len(ids))
        blocked_streak = 0
        for sid in ids:
            prev = ctx.store.get_row(NAME, sid)
            # 只有"正文真在手上"才算做完：有链接没文件、上轮 403 的都要重试。
            if prev is not None and (prev["blob_path"] or not ctx.download
                                     or prev["access"] == "login"):
                ctx.emit("skip", id=sid)
                continue
            if prev is not None:
                ctx.emit("retry", id=sid)
            item_url = f"{BASE}/en/code/{sid}"
            item = get(ctx, item_url)
            if item.status != 200:
                # 不可达不是"没看见"：落一行证据，并计入 seen/limit（否则一轮会把
                # 全站条目都当成新条目试一遍，正是 403 连环的放大器）。
                ctx.save(Row(
                    source_site=NAME, source_id=sid, url=item_url,
                    has_source=0, access="blocked", http_status=item.status,
                    notes=f"条目页 HTTP {item.status}（重试后仍不可达）",
                ))
                ctx.emit("warn", id=sid, msg=f"item HTTP {item.status}")
                blocked_streak += 1
                # 连续 403 不是「这几条坏了」，而是配额用完了：继续打只会把窗口拉更长。
                if item.status in (403, 429) and blocked_streak >= MAX_BLOCKED_STREAK:
                    ctx.emit("page_stop", page=page, status=item.status,
                             msg=f"连续 {blocked_streak} 条不可达，疑似配额耗尽，先停")
                    return {"seen": ctx.seen, "new": ctx.new,
                            "with_source": ctx.with_source}
                if ctx.should_stop():
                    break
                continue
            blocked_streak = 0
            meta = parse_item(item.text, sid)
            code = fetch_source(ctx, sid, meta["dl_path"]) if ctx.download else ""
            row = rows_from_item(item.text, sid, code)
            row.http_status = item.status
            if code:
                ext = "mq5" if ".mq5" in meta["dl_path"].lower() else "mq4"
                row.blob_path = ctx.save_blob(NAME, sid, code, ext)
            ctx.save(row)
            if ctx.should_stop():
                break
        ctx.emit("page", page=page, items=len(ids), new=ctx.new)
        page += 1
    return {"seen": ctx.seen, "new": ctx.new, "with_source": ctx.with_source}
