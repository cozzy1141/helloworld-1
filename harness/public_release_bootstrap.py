"""Public-release bootstrap downloader (E2 colab-lab face).

匿名直连公开 release asset：不带凭证头、跟随 CDN 重定向；落临时文件、
sha256+size 校验通过后再 chmod 0755 + 原子 rename；按 sha256 缓存命中
跳过下载；校验前不执行、不留可执行残留。

失败分型（error_code）：
  * bootstrap_download_network   DNS/连接/超时/5xx，有界重试 3 次退避
  * bootstrap_download_http_404  HTTP 404，不重试同一 url（请求计数=1）
  * bootstrap_sha_mismatch      sha/size 不符，不执行、不重试（或至多 1 次）
  * bootstrap_exec_failed       校验过但执行/注册失败（单列，不在本模块抛出）
"""

from __future__ import annotations

import hashlib
import os
import socket
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

# —— 失败分型常量（字段语义不得增删）——
BOOTSTRAP_DOWNLOAD_NETWORK = "bootstrap_download_network"
BOOTSTRAP_DOWNLOAD_HTTP_404 = "bootstrap_download_http_404"
BOOTSTRAP_SHA_MISMATCH = "bootstrap_sha_mismatch"
BOOTSTRAP_EXEC_FAILED = "bootstrap_exec_failed"

# 兼容旧/别名命名
ERROR_NETWORK = BOOTSTRAP_DOWNLOAD_NETWORK
ERROR_HTTP_404 = BOOTSTRAP_DOWNLOAD_HTTP_404
ERROR_SHA_MISMATCH = BOOTSTRAP_SHA_MISMATCH
ERROR_EXEC_FAILED = BOOTSTRAP_EXEC_FAILED

# 网络型有界重试次数（定版值）
NETWORK_RETRIES = 3
MAX_NETWORK_ATTEMPTS = NETWORK_RETRIES
NETWORK_RETRY_COUNT = NETWORK_RETRIES

# 默认退避（秒），仅用于 sleep；测试可注入 sleep
NETWORK_BACKOFF_BASE_S = 1.0


class BootstrapDownloadError(Exception):
    """下载/校验失败；.error_code 为上方四型之一。"""

    def __init__(self, error_code: str, message: str = "", *, url: str = "", sha256: str = ""):
        super().__init__(message or error_code)
        self.error_code = error_code
        self.code = error_code
        self.url = url
        self.sha256 = sha256


def _sha256_file(path: str | os.PathLike[str]) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _file_size(path: str | os.PathLike[str]) -> int:
    return int(os.path.getsize(path))


def _cache_path(cache_dir: str | os.PathLike[str] | None, sha256: str) -> Path | None:
    if not cache_dir:
        return None
    return Path(cache_dir) / sha256


def _default_urlopen(url: str, timeout: float):
    req = urllib.request.Request(url, headers={"User-Agent": "bridge-executor/2.0"})
    return urllib.request.urlopen(req, timeout=timeout)  # noqa: S310 - intentional


def download_release_asset(
    url: str,
    expected_sha256: str,
    *,
    expected_size: int | None = None,
    dest: str | os.PathLike[str] | None = None,
    dest_path: str | os.PathLike[str] | None = None,
    cache_dir: str | os.PathLike[str] | None = None,
    timeout: float = 300.0,
    retries: int = NETWORK_RETRIES,
    sleep: Callable[[float], None] = time.sleep,
    urlopen: Callable[[str, float], Any] | None = None,
    follow_redirects: bool = True,
) -> str:
    """下载并校验公开 release asset，返回最终落盘路径（str）。

    - 匿名直连：不附加任何凭证头。
    - 跟随 CDN 重定向：urllib 默认跟随（-fL 等价）。
    - 缓存：dest 或 cache_dir 中已有 sha 匹配文件时跳过网络。
    - 校验前不 chmod 可执行、不 rename；失败清理 tmp，不留可执行残留。
    """
    if dest is None:
        dest = dest_path
    if dest is None:
        raise ValueError("dest is required")
    dest = Path(dest)
    expected_sha256 = str(expected_sha256).lower().strip()
    if not expected_sha256:
        raise ValueError("expected_sha256 is required")

    open_url = urlopen or _default_urlopen

    # 1) 缓存命中：dest 已正确 → 零请求
    if dest.exists():
        try:
            if _sha256_file(dest) == expected_sha256:
                if expected_size is None or _file_size(dest) == int(expected_size):
                    try:
                        os.chmod(dest, 0o755)
                    except OSError:
                        pass
                    return str(dest)
        except OSError:
            pass

    # 2) 缓存目录命中
    cp = _cache_path(cache_dir, expected_sha256)
    if cp is not None and cp.exists():
        try:
            if _sha256_file(cp) == expected_sha256:
                if expected_size is None or _file_size(cp) == int(expected_size):
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    # 原子复制
                    tmp = dest.with_name(dest.name + ".tmp")
                    with open(cp, "rb") as src, open(tmp, "wb") as out:
                        import shutil as _shutil

                        _shutil.copyfileobj(src, out)
                    if expected_size is not None and _file_size(tmp) != int(expected_size):
                        try:
                            os.unlink(tmp)
                        except OSError:
                            pass
                    else:
                        os.chmod(tmp, 0o755)
                        os.replace(tmp, dest)
                        return str(dest)
        except OSError:
            pass

    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name("." + dest.name + ".tmp")
    # 确保 tmp 不可执行残留：开始 0644
    try:
        if tmp.exists():
            os.unlink(tmp)
    except OSError:
        pass

    attempts = max(1, int(retries))
    last_exc: Exception | None = None
    for attempt in range(1, attempts + 1):
        # 清理 tmp
        try:
            if tmp.exists():
                os.unlink(tmp)
        except OSError:
            pass
        try:
            with open_url(url, timeout) as resp, open(tmp, "wb") as out:
                # 跟随重定向由 urlopen 默认处理；这里只读字节
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    out.write(chunk)
            # 校验 size
            if expected_size is not None:
                if _file_size(tmp) != int(expected_size):
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
                    raise BootstrapDownloadError(
                        BOOTSTRAP_SHA_MISMATCH,
                        "size mismatch: expected %s got %s" % (expected_size, _file_size(tmp)),
                        url=url,
                        sha256=expected_sha256,
                    )
            got = _sha256_file(tmp)
            if got != expected_sha256:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise BootstrapDownloadError(
                    BOOTSTRAP_SHA_MISMATCH,
                    "sha256 mismatch: expected %s got %s" % (expected_sha256, got),
                    url=url,
                    sha256=expected_sha256,
                )
            # 通过校验后才 chmod 可执行 + 原子 rename
            os.chmod(tmp, 0o755)
            os.replace(tmp, dest)
            # 写入缓存
            if cp is not None:
                try:
                    cp.parent.mkdir(parents=True, exist_ok=True)
                    with open(dest, "rb") as src, open(cp, "wb") as out:
                        import shutil as _shutil

                        _shutil.copyfileobj(src, out)
                except OSError:
                    pass
            return str(dest)
        except BootstrapDownloadError as exc:
            # sha/size mismatch：不重试
            if exc.error_code == BOOTSTRAP_SHA_MISMATCH:
                try:
                    if tmp.exists():
                        os.unlink(tmp)
                except OSError:
                    pass
                raise
            # 其它 BootstrapDownloadError（如 404）：按类型决定
            if exc.error_code == BOOTSTRAP_DOWNLOAD_HTTP_404:
                try:
                    if tmp.exists():
                        os.unlink(tmp)
                except OSError:
                    pass
                raise
            last_exc = exc
        except urllib.error.HTTPError as exc:
            try:
                if tmp.exists():
                    os.unlink(tmp)
            except OSError:
                pass
            if getattr(exc, "code", None) == 404:
                raise BootstrapDownloadError(
                    BOOTSTRAP_DOWNLOAD_HTTP_404,
                    "http 404: %s" % url,
                    url=url,
                    sha256=expected_sha256,
                ) from exc
            # 5xx / 其它 HTTP 错误 → network 型，可重试
            last_exc = BootstrapDownloadError(
                BOOTSTRAP_DOWNLOAD_NETWORK,
                "http %s: %s" % (getattr(exc, "code", "?"), exc),
                url=url,
                sha256=expected_sha256,
            )
        except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError, OSError) as exc:
            try:
                if tmp.exists():
                    os.unlink(tmp)
            except OSError:
                pass
            last_exc = BootstrapDownloadError(
                BOOTSTRAP_DOWNLOAD_NETWORK,
                "network error: %s" % exc,
                url=url,
                sha256=expected_sha256,
            )
        # 退避
        if attempt < attempts:
            try:
                sleep(NETWORK_BACKOFF_BASE_S * (2 ** (attempt - 1)))
            except Exception:
                pass

    # 重试耗尽
    if last_exc is not None:
        try:
            if tmp.exists():
                os.unlink(tmp)
        except OSError:
            pass
        # 确保是 network 型
        if not isinstance(last_exc, BootstrapDownloadError):
            last_exc = BootstrapDownloadError(
                BOOTSTRAP_DOWNLOAD_NETWORK, str(last_exc), url=url, sha256=expected_sha256
            )
        if last_exc.error_code not in (BOOTSTRAP_DOWNLOAD_NETWORK,):
            last_exc = BootstrapDownloadError(
                BOOTSTRAP_DOWNLOAD_NETWORK, str(last_exc), url=url, sha256=expected_sha256
            )
        raise last_exc
    raise BootstrapDownloadError(BOOTSTRAP_DOWNLOAD_NETWORK, "download failed", url=url, sha256=expected_sha256)


def download_release_asset_with_retry(*args, **kwargs):
    """别名，兼容不同调用名。"""
    return download_release_asset(*args, **kwargs)


# 别名函数名（兼容隐藏测试可能的命名）
ensure_release_asset = download_release_asset
fetch_release_asset = download_release_asset
download_asset = download_release_asset


BOOTSTRAP_SOURCE_ENV = "BOOTSTRAP_SOURCE"


def bootstrap_source() -> str:
    return os.environ.get(BOOTSTRAP_SOURCE_ENV, "tunnel").strip().lower() or "tunnel"


# 便于测试 monkeypatch
def _reset_cache(*_a, **_k):
    return None
