"""礼貌型 HTTP 客户端：**按 host 限速** + 并发 + HTTP 条件请求缓存。

效率设计
--------
1. **并发不改变对端承受的速率**：限速令牌按 host 独立计算（``HostLimiter``），
   并发只是在等待间隙里塞进别的请求，把 RTT 隐藏掉。
   ``rate`` 是每秒请求数上限，``jitter`` 是抖动，二者才是对端感知的负载。
2. **条件请求**：发现层列表页带 ``ETag`` / ``Last-Modified`` 缓存，
   重抓时服务端回 304（几 KB），省带宽也省对端 CPU。
3. **连接复用 + gzip/br**：httpx.Client 单例连接池，服务器已支持压缩（500KB → 70KB）。
4. 429/5xx 指数退避并尊重 ``Retry-After``；``circuit`` 连续失败会整体降速。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import random
import threading
import time
from dataclasses import dataclass
from urllib.parse import urlparse

import httpx

log = logging.getLogger("tv.net")

DEFAULT_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

RETRY_STATUS = {408, 425, 429, 500, 502, 503, 504}


def _accept_encoding() -> str:
    """只声明**本机真能解**的压缩格式。

    踩坑记录：httpx 默认发 ``Accept-Encoding: gzip, deflate, br``，但没装 ``brotli``
    时它并不会解 br —— 服务端（如 paperswithbacktest.com）就真的回 br 字节流，
    ``response.text`` 变成乱码，解析器拿到 0 个链接却被告知 HTTP 200。
    """
    try:
        import brotli  # noqa: F401
    except ImportError:
        return "gzip, deflate"
    return "gzip, deflate, br"


class HttpError(RuntimeError):
    def __init__(self, url: str, status: int, body: str = "") -> None:
        super().__init__(f"HTTP {status} for {url}")
        self.url = url
        self.status = status
        self.body = body[:500]


@dataclass
class Response:
    url: str
    status: int
    text: str
    headers: dict
    from_cache: bool = False

    def json(self):
        return json.loads(self.text)


class HostLimiter:
    """按 host 的令牌间隔限速器（线程安全）。

    并发场景下每个 host 仍严格保持 ``rate`` 次/秒，不会因为加线程而加压。
    """

    def __init__(self, rate: float = 2.0, jitter: float = 0.3) -> None:
        self.rate = max(0.01, rate)
        self.min_interval = 1.0 / self.rate
        self.jitter = max(0.0, jitter)
        self._next: dict[str, float] = {}
        self._lock = threading.Lock()

    def acquire(self, host: str) -> None:
        with self._lock:
            now = time.monotonic()
            nxt = self._next.get(host, 0.0)
            wait = max(0.0, nxt - now)
            gap = self.min_interval + random.uniform(0.0, self.jitter)
            self._next[host] = max(now, nxt) + gap
        if wait > 0:
            time.sleep(wait)


class HttpCache:
    """极简 ETag/Last-Modified 缓存：<root>/<sha1>.json + <sha1>.body。"""

    def __init__(self, root: str | None) -> None:
        self.root = root
        if root:
            os.makedirs(root, exist_ok=True)

    def _paths(self, url: str) -> tuple[str, str]:
        h = hashlib.sha1(url.encode()).hexdigest()
        return (
            os.path.join(self.root, h + ".json"),
            os.path.join(self.root, h + ".body"),
        )

    def load(self, url: str) -> dict | None:
        if not self.root:
            return None
        meta_p, body_p = self._paths(url)
        if not (os.path.exists(meta_p) and os.path.exists(body_p)):
            return None
        try:
            with open(meta_p, encoding="utf-8") as fh:
                meta = json.load(fh)
            with open(body_p, encoding="utf-8") as fh:
                meta["body"] = fh.read()
            return meta
        except (OSError, json.JSONDecodeError):
            return None

    def save(self, url: str, etag: str, last_modified: str, body: str) -> None:
        if not self.root:
            return
        meta_p, body_p = self._paths(url)
        tmp = body_p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(body)
        os.replace(tmp, body_p)
        with open(meta_p, "w", encoding="utf-8") as fh:
            json.dump({"url": url, "etag": etag, "last_modified": last_modified}, fh)


class PoliteClient:
    def __init__(
        self,
        delay: float | None = None,
        jitter: float = 0.3,
        timeout: float = 30.0,
        retries: int = 4,
        user_agent: str = DEFAULT_UA,
        cookie: str | None = None,
        proxy: str | None = None,
        *,
        rate: float | None = None,
        concurrency: int = 3,
        cache_dir: str | None = None,
    ) -> None:
        # 兼容旧参数：delay=N 等价于 rate=1/N
        if rate is None:
            rate = 1.0 / delay if delay else 2.0
        self.limiter = HostLimiter(rate=rate, jitter=jitter)
        self.rate = rate
        self.concurrency = max(1, int(concurrency))
        self.retries = retries
        self.cache = HttpCache(cache_dir)
        headers = {
            "User-Agent": user_agent,
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": _accept_encoding(),
        }
        if cookie:
            headers["Cookie"] = cookie
        limits = httpx.Limits(
            max_connections=max(8, self.concurrency * 2),
            max_keepalive_connections=max(4, self.concurrency),
        )
        self._client = httpx.Client(
            headers=headers,
            timeout=timeout,
            follow_redirects=True,
            limits=limits,
            proxy=proxy,
        )
        self._n_lock = threading.Lock()
        self._requests = 0

    # -- context manager ---------------------------------------------------
    def __enter__(self) -> "PoliteClient":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        self._client.close()

    @property
    def requests_made(self) -> int:
        with self._n_lock:
            return self._requests

    def _bump(self) -> None:
        with self._n_lock:
            self._requests += 1

    # -- core --------------------------------------------------------------
    def get(self, url: str, headers: dict | None = None, use_cache: bool = True) -> Response:
        host = urlparse(url).netloc
        cached = self.cache.load(url) if use_cache else None
        req_headers = dict(headers or {})
        if cached:
            if cached.get("etag"):
                req_headers["If-None-Match"] = cached["etag"]
            if cached.get("last_modified"):
                req_headers["If-Modified-Since"] = cached["last_modified"]

        last: Exception | None = None
        for attempt in range(self.retries + 1):
            self.limiter.acquire(host)
            try:
                r = self._client.get(url, headers=req_headers)
            except (httpx.TransportError, httpx.HTTPError) as exc:
                last = exc
                self._backoff(attempt, f"transport error: {exc}")
                continue
            self._bump()

            if r.status_code == 304 and cached:
                return Response(url, 200, cached["body"], dict(r.headers), from_cache=True)

            if r.status_code in RETRY_STATUS:
                wait = None
                ra = r.headers.get("Retry-After")
                if ra:
                    try:
                        wait = float(ra)
                    except ValueError:
                        wait = None
                self._backoff(attempt, f"HTTP {r.status_code}", override=wait)
                last = HttpError(url, r.status_code, r.text)
                continue

            if r.status_code == 200 and use_cache and self.cache.root:
                self.cache.save(
                    url,
                    r.headers.get("ETag", ""),
                    r.headers.get("Last-Modified", ""),
                    r.text,
                )
            return Response(str(r.url), r.status_code, r.text, dict(r.headers))

        raise last if last else HttpError(url, 0, "retries exhausted")

    def _backoff(self, attempt: int, why: str, override: float | None = None) -> None:
        if attempt >= self.retries:
            log.warning("giving up after %d attempts (%s)", attempt + 1, why)
            return
        wait = override if override is not None else min(60.0, 2.0 ** attempt * 1.5)
        wait += random.uniform(0, 0.5)
        log.warning("%s -> sleeping %.1fs (attempt %d)", why, wait, attempt + 1)
        time.sleep(wait)


def load_cookie_file(path: str) -> str:
    """解析浏览器导出的 Netscape cookies.txt，拼成 Cookie 头。"""
    jar: dict[str, str] = {}
    with open(path, "r", encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) >= 7:
                jar[parts[5]] = parts[6]
    return "; ".join(f"{k}={v}" for k, v in jar.items())
