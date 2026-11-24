#!/usr/bin/env python3
"""Colab 执行端租约（executor lease）。

普通 GPU 任务的生命周期是「分配 runtime → 跑一段代码 → finally 释放」，因此任何
由任务启动的后台进程都活不过任务，而且 ``remote_runner.run_code`` 的 ``finally``
一定会 ``unassign_runtime``。要把 bridge 执行端长期挂在 Colab 上，必须把「租约」
建模成独立实体：

    allocate_runtime(token, "")          # CPU runtime；"" 才会省略 GPU variant
      → start_keepalive(token, endpoint) # 每 60s 续命，线程随 admin 退出
      → create_session(...)              # 用 kernel 执行 bootstrap
      → execute_code(安装 pi / setsid 启动 bridge serve)
      → 持久化 lease 元数据（不含任何 token）
      → stop/TTL：杀远端 serve、停 keepalive；默认**不** unassign

设计约束（和任务书一致）：

* 只用标准库；所有远端依赖都通过构造函数注入，测试可以完全离线。
* ``token`` / ``proxy_token`` 不写 state、不写日志；异常信息先打码再落盘。
* CPU runtime 仍然占用该 Colab 账号唯一的 runtime 槽位，所以只要 lease 处于
  ``starting/active/stopping``，调度器就必须把这个账号视为 holding。
* 停止默认不 ``unassign``：colab-lab 的经验是强制 unassign 更容易把账号推进
  412/惩罚态。需要时用 ``force_unassign=True``。
* admin 重启后 lease 进入 active 恢复流程：重新 allocate（大概率复用同一个
  runtime）→ keepalive → probe；endpoint 变了或进程不在了就标记 lost。
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import math
import os
import re
import subprocess
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

#: 结构化日志进 admin 日志（admin 用 logging_setup 配根日志器）。
logger = logging.getLogger(__name__)

# —— 状态机 ——

LEASE_STARTING = "starting"
LEASE_ACTIVE = "active"
LEASE_STOPPING = "stopping"
LEASE_STOPPED = "stopped"
LEASE_FAILED = "failed"
LEASE_LOST = "lost"

LEASE_STATUSES = (LEASE_STARTING, LEASE_ACTIVE, LEASE_STOPPING,
                  LEASE_STOPPED, LEASE_FAILED, LEASE_LOST)
#: 这些状态仍然占着账号的 runtime 槽位，GPU 调度必须把它们视为 holding。
HOLDING_STATUSES = frozenset({LEASE_STARTING, LEASE_ACTIVE, LEASE_STOPPING})
TERMINAL_STATUSES = frozenset({LEASE_STOPPED, LEASE_FAILED, LEASE_LOST})

#: CPU 运行时必须传空字符串；传 "CPU" 会得到 GPU variant + accelerator=CPU。
DEFAULT_ACCELERATOR = ""
DEFAULT_DISPLAY_ACCELERATOR = "CPU"
DEFAULT_RELAY_URL = "wss://colab-relay.stickland.top/v1/tunnel/register"
DEFAULT_NAME = "colab"
DEFAULT_ROOTS = "/work,/tmp,/content"
DEFAULT_PI_PACKAGE = "@earendil-works/pi-coding-agent@1.5.2"
DEFAULT_TTL_S = 6 * 3600
BOOTSTRAP_TIMEOUT_S = 900
PROBE_TIMEOUT_S = 30
MONITOR_INTERVAL_S = 30.0
#: active 租约的周期探活；连续失败 PROBE_FAIL_LIMIT 次后才做完整恢复/判 lost。
PROBE_INTERVAL_S = 60.0
PROBE_FAIL_LIMIT = 4
#: probe_failures 达到该值时标记 degraded：bridge 停接新会话，但已有
#: 会话的接续不受影响；达到 PROBE_FAIL_LIMIT 才走完整恢复。
PROBE_DEGRADED_AT = 2
#: 到期前主动轮换：剩余时间低于 ROTATE_BEFORE_S 时标记 rotation=scheduled；
#: 低于 ROTATE_GRACE_S 时停旧建新（单 runtime 槽位，无法双租约并行）。
ROTATE_BEFORE_S = 1800
ROTATE_GRACE_S = 300
#: 三档：新租约就绪后从执行端同步工作目录（执行端才是最新的；控制面滞后）。
#: 只同步这几个路径，不含 node_modules。
WORKSPACE_EXEC_HOST = "8.219.203.228"
WORKSPACE_PATHS = ("newapi/src", "newapi/tests", "newapi/reports",
                   "newapi/package.json", "newapi/DESIGN.md")
WORKSPACE_CHUNK_CHARS = 131072  # base64 分片，每片 128KB
WORKSPACE_SYNC_TIMEOUT_S = 300
MAX_ERROR_CHARS = 500
#: Colab 用 notebook hash 识别“同一个 runtime 申请”。必须稳定，否则每次恢复都会
#: 新开一份 runtime；命名空间和 GPU provider 区分开，避免误复用 GPU runtime。
LEASE_NBH_PREFIX = "bridge-lease"
_ALLOC_LOCK = threading.Lock()


def notebook_hash_for(account: str, name: str = DEFAULT_NAME) -> str:
    raw = hashlib.sha1(f"{LEASE_NBH_PREFIX}:{account}:{name}".encode()).hexdigest()[:32]
    return raw + "." * (44 - len(raw))


class LeaseError(Exception):
    """租约业务错误。admin 层把它翻译成稳定的 HTTP 错误码。"""

    status = 400
    default_code = "lease_error"

    def __init__(self, message: str, error_code: str | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code or self.default_code


class LeaseNotFound(LeaseError, LookupError):
    status = 404
    default_code = "lease_not_found"


class LeaseConflict(LeaseError):
    status = 409
    default_code = "lease_conflict"


class LeaseBadState(LeaseError):
    status = 409
    default_code = "lease_bad_state"


# —— 配置 ——

#: 租约名白名单：只允许字母/数字/_/./-。name 会进 Colab 侧 bootstrap 模板
#: 的 pkill/pgrep 命令行（见 kill_old），含 shell 元字符（引号、分号、$ 等）
#: 的名字可突破单引号引用执行任意命令；创建/加载时即拒绝。
LEASE_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
#: npm 包名白名单（同理进模板的 `npm i -g` 命令行）。
NPM_PACKAGE_RE = re.compile(r"^(@[A-Za-z0-9_.-]+/)?[A-Za-z0-9_.-]+(@[0-9][0-9A-Za-z.-]*)?$")


def validate_lease_name(name: str) -> str:
    """校验租约名；非法时 raise ValueError。"""
    if not isinstance(name, str) or not LEASE_NAME_RE.fullmatch(name):
        raise ValueError(
            f"invalid lease name {name!r}: only [A-Za-z0-9_.-] allowed")
    return name


def validate_npm_package(package: str) -> str:
    """校验 npm 包名（scope/name@version）；非法时 raise ValueError。"""
    if not isinstance(package, str) or not NPM_PACKAGE_RE.fullmatch(package):
        raise ValueError(f"invalid npm package {package!r}")
    return package


@dataclass
class LeaseConfig:
    """非敏感配置。真正的 token 永远由 token_for 在运行时取。"""

    def __post_init__(self) -> None:
        # name / pi_package 会渲染进 Colab 侧模板的 shell 命令行，创建时即
        # 做白名单校验（见 validate_lease_name / validate_npm_package）。
        validate_lease_name(self.name)
        validate_npm_package(self.pi_package)

    accelerator: str = DEFAULT_ACCELERATOR       # allocate_runtime 的第二个参数
    display_accelerator: str = DEFAULT_DISPLAY_ACCELERATOR
    name: str = DEFAULT_NAME
    relay_url: str = DEFAULT_RELAY_URL
    roots: str = DEFAULT_ROOTS
    max_jobs: int = 2
    max_sessions: int = 2
    #: 动态会话容量：单会话预估 MB（0=关闭，退回固定 max_sessions）。
    #: 启用后 serve 按「当前会话数 + 余量/(实测单会话占用) - 1」计算上限。
    session_mem_mb: int = 0
    session_idle: str = "45m"
    timeout: str = "1h"
    detach_grace: str = "90s"
    #: 控制面本地二进制（同时用于计算 sha256）；Colab 侧通过 bridge_url 下载。
    bridge_path: str = ""
    bridge_url: str = ""
    bridge_sha256: str = ""
    bridge_install_path: str = "/usr/local/bin/bridge"
    log_path: str = "/tmp/bridge-serve.log"
    pid_path: str = "/tmp/bridge-colab.pid"
    pi_package: str = DEFAULT_PI_PACKAGE
    pi_enabled: bool = True
    #: 远端工件清单（Bun/ACP adapter/npm 包之外的二进制）。空表示用
    #: harness/artifacts-colab.json。下载按 sha256 校验，落在内容寻址缓存里，
    #: Colab 重启后只要缓存还在就不重复下载。
    artifacts_path: str = ""
    artifacts_enabled: bool = True
    #: Colab 侧 adapter/CLI 孤儿回收。默认只观察（enforce=False），
    #: 等日志/面板确认不会误杀后再 opt-in。只处理“父进程已退出（PPID=1）
    #: 且存活超过 min_age”的已知 adapter，不碰会话进程树。
    reap_enforce: bool = False
    reap_min_age_s: int = 900
    bootstrap_timeout_s: int = BOOTSTRAP_TIMEOUT_S
    ttl_s: float | None = DEFAULT_TTL_S
    monitor_interval_s: float = MONITOR_INTERVAL_S
    probe_interval_s: float = PROBE_INTERVAL_S
    #: 探活失败阈值：达到 probe_degraded_at 标记 degraded，达到
    #: probe_fail_limit 才走完整恢复（见 _probe_active）。
    probe_fail_limit: int = PROBE_FAIL_LIMIT
    probe_degraded_at: int = PROBE_DEGRADED_AT
    #: 到期前轮换阈值（秒）：见 maybe_rotate。
    rotate_before_s: int = ROTATE_BEFORE_S
    rotate_grace_s: int = ROTATE_GRACE_S
    #: 三档：新租约就绪后从执行端同步工作目录。
    sync_workspace: bool = True
    workspace_exec_host: str = WORKSPACE_EXEC_HOST
    workspace_chunk_chars: int = WORKSPACE_CHUNK_CHARS
    #: 失败/停止时是否强制 unassign。默认 False，见模块文档。
    unassign_on_stop: bool = False
    #: 发布给 bridge 调度器的公开租约文件（不含 token）。
    #: bridge 侧用 BRIDGE_COLAB_LEASE 指向同一个路径；空表示不发布。
    state_file: str = ""
    #: 文件里的 backend 名；默认与 name 相同（也对应 backends.json 的 name）。
    state_backend: str = ""

    def as_public(self) -> dict[str, Any]:
        """overview 用：不暴露路径细节里的敏感值（这里本来也没有 token）。"""
        return {
            "name": self.name,
            "accelerator": self.display_accelerator,
            "relay_url": self.relay_url,
            "roots": self.roots,
            "pi_package": self.pi_package,
            "bridge_sha256": self.bridge_sha256,
            "bridge_url_configured": bool(self.bridge_url),
            "bridge_available": bool(self.bridge_path and Path(self.bridge_path).is_file()),
            "ttl_s": self.ttl_s,
        }


# —— 默认远端依赖（真实现，测试全部替换）——

def _runtime():
    from mcp_server_colab_exec import colab_runtime as cr

    return cr


def default_allocate(token: str, accelerator: str,
                     notebook_hash: str | None = None) -> dict[str, Any]:
    cr = _runtime()
    if not notebook_hash:
        return cr.allocate_runtime(token, accelerator)
    # colab_runtime.allocate_runtime 只接受 accelerator，nbh 由模块全局函数生成；
    # 这里在锁内临时替换，保证并发租约不会互相串 hash。
    with _ALLOC_LOCK:
        old = cr.generate_notebook_hash
        cr.generate_notebook_hash = lambda: notebook_hash
        try:
            return cr.allocate_runtime(token, accelerator)
        finally:
            cr.generate_notebook_hash = old


def default_start_keepalive(token: str, endpoint: str):
    return _runtime().start_keepalive(token, endpoint)


class _RefreshingKeepalive:
    """每 60s 重新取账号 token 再 ping Colab keep-alive。

    为什么不用 cr.start_keepalive：它把 access token 固定在启动时刻，OAuth access
    token 1h 就过期，之后 ping 静默 401，runtime 被回收——2026-11-23 就是因此
    9 条租约同时 "stopped"。这里用 token_for(account) 每次都取最新 token。
    返回对象兼容 threading.Event 的 set()/is_set() 接口。
    """

    def __init__(self, token_for: Callable[[str], str], account: str,
                 endpoint: str, initial_token: str = ""):
        import threading as _t
        self._event = _t.Event()
        self._token_for = token_for
        self._account = account
        self._endpoint = endpoint
        self._initial = initial_token
        self._last_status = 0
        self._thread = _t.Thread(target=self._run, name="lease-keepalive", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        import requests
        from mcp_server_colab_exec import colab_runtime as cr
        while not self._event.is_set():
            try:
                tok = self._token_for(self._account) or self._initial
                headers = cr._colab_headers(tok, {"X-Colab-Tunnel": "Google"})
                r = requests.get(f"{cr.COLAB_API}/tun/m/{self._endpoint}/keep-alive/",
                                 headers=headers, params={"authuser": "0"}, timeout=15)
                self._last_status = r.status_code
            except Exception:  # noqa: BLE001 - keepalive 失败不该杀掉租约线程
                pass
            self._event.wait(60)

    def set(self) -> None:
        self._event.set()

    def is_set(self) -> bool:
        return self._event.is_set()


def refreshing_start_keepalive(token_for: Callable[[str], str], account: str,
                               endpoint: str) -> _RefreshingKeepalive:
    return _RefreshingKeepalive(token_for, account, endpoint)


def default_create_session(proxy_url: str, proxy_token: str) -> str:
    return _runtime().create_session(proxy_url, proxy_token)


def default_execute_code(proxy_url: str, proxy_token: str, kernel_id: str,
                         code: str, *, timeout: int, access_token: str,
                         endpoint: str) -> tuple[str, str, int]:
    return _runtime().execute_code(
        proxy_url, proxy_token, kernel_id, code,
        timeout=timeout, access_token=access_token, endpoint=endpoint)


def default_unassign(token: str, endpoint: str) -> Any:
    return _runtime().unassign_runtime(token, endpoint)


def default_workspace_fetch(exec_host: str = WORKSPACE_EXEC_HOST) -> bytes:
    """从执行端取工作目录 tarball（gzip）。失败抛异常，由调用方消化。

    执行端容器里的 /work/newapi 才是最新的；控制面滞后，不能当源。
    只取 WORKSPACE_PATHS 点名的路径，不含 node_modules。
    """
    cmd = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
           f"root@{exec_host}", "docker", "exec", "bridge-executor", "tar",
           "-czf", "-", "-C", "/work", *WORKSPACE_PATHS]
    r = subprocess.run(cmd, capture_output=True, timeout=WORKSPACE_SYNC_TIMEOUT_S)
    if r.returncode != 0:
        raise RuntimeError(
            f"workspace fetch failed rc={r.returncode} "
            f"{(r.stderr or b'')[-200:].decode('utf-8', 'replace')}")
    if not r.stdout:
        raise RuntimeError("workspace fetch returned empty tarball")
    return r.stdout


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _redact(text: Any, *secrets: str) -> str:
    out = str(text or "")
    for secret in secrets:
        if secret:
            out = out.replace(secret, "…")
    return out[:MAX_ERROR_CHARS]


def _lost_reason_from(exc: Exception) -> str:
    """把恢复异常归类成稳定的 lost_reason（只用异常类型和已知常量子串，
    不含 token/敏感信息；colab_api_error 后只跟异常类型名，不跟原文）。"""
    msg = str(exc)
    if "endpoint 不一致" in msg:
        return "endpoint_changed"
    if "bridge serve 不在了" in msg:
        return "serve_unresponsive"
    name = type(exc).__name__
    if name in ("ConnectionError", "TimeoutError", "ConnectTimeout",
                "ReadTimeout", "ConnectionResetError"):
        return "colab_api_error:" + name
    return "recover_failed:" + name


def _marker(stdout: str, name: str) -> str | None:
    m = re.search(rf"^{re.escape(name)}\s+(.+)$", stdout or "", re.M)
    return m.group(1).strip() if m else None


# —— bootstrap（在 Colab kernel 里执行）——

DEFAULT_ARTIFACT_CACHE = "/work/.cache/colab-lab/artifacts"
DEFAULT_ARTIFACT_MANIFEST = "/work/.colab-lab/manifest.json"


def default_artifacts_path() -> str:
    return str(Path(__file__).resolve().parent / "artifacts-colab.json")


def load_artifacts(path: str = "") -> dict[str, Any]:
    """读取远端工件清单；文件缺失/损坏时返回空清单。

    清单本身不含秘密，只描述“从哪下载、期望 sha256、装到哪”。下载失败不应
    让整个 lease 失败：bridge/pi 仍然可用，只是 ACP adapter 暂时不可用。
    """
    empty = {"version": 1, "cache_dir": DEFAULT_ARTIFACT_CACHE,
             "manifest_path": DEFAULT_ARTIFACT_MANIFEST,
             "artifacts": [], "links": []}
    try:
        doc = json.loads(Path(path or default_artifacts_path()).read_text())
    except (OSError, ValueError):
        return empty
    if not isinstance(doc, dict):
        return empty
    out = dict(empty)
    out.update({k: doc[k] for k in ("version", "cache_dir", "manifest_path")
                if k in doc})
    rows = doc.get("artifacts")
    if isinstance(rows, list):
        out["artifacts"] = [r for r in rows if isinstance(r, dict) and r.get("name")]
    links = doc.get("links")
    if isinstance(links, list):
        out["links"] = [link for link in links
                        if isinstance(link, dict) and link.get("path") and link.get("target")]
    return out


def _pi_version_from_package(package: str) -> str:
    """从 @scope/pi-coding-agent@1.5.2 提取 1.5.2；取不到返回空。"""
    import re as _re

    m = _re.search(r"@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$", package.strip())
    return m.group(1) if m else ""


# 用 .replace 而不是 f-string：脚本里本身有大量 {}，f-string 可读性太差。
_BOOTSTRAP_TEMPLATE = r'''
import hashlib, io, json, os, shutil, signal, subprocess, sys, tarfile, time, urllib.request

BRIDGE_URL = @@BRIDGE_URL@@
BRIDGE_SHA = @@BRIDGE_SHA@@
BRIDGE_BIN = @@BRIDGE_BIN@@
RELAY = @@RELAY@@
NAME = @@NAME@@
ROOTS = @@ROOTS@@
MAX_JOBS = @@MAX_JOBS@@
MAX_SESSIONS = @@MAX_SESSIONS@@
SESSION_MEM_MB = @@SESSION_MEM_MB@@
SESSION_IDLE = @@SESSION_IDLE@@
TIMEOUT = @@TIMEOUT@@
DETACH_GRACE = @@DETACH_GRACE@@
LOG = @@LOG@@
PIDFILE = @@PIDFILE@@
RELAY_TOKEN = @@RELAY_TOKEN@@
PI_PACKAGE = @@PI_PACKAGE@@
PI_ENABLED = @@PI_ENABLED@@
RUNTIME_ID = @@RUNTIME_ID@@
LEASE_EXPIRES = @@LEASE_EXPIRES@@
ACCELERATOR = @@ACCELERATOR@@
PI_VERSION = @@PI_VERSION@@
ARTIFACT_CACHE = @@ARTIFACT_CACHE@@
ARTIFACT_MANIFEST = @@ARTIFACT_MANIFEST@@
ARTIFACTS = @@ARTIFACTS@@
LINKS = @@LINKS@@
REAP_ENFORCE = @@REAP_ENFORCE@@
REAP_MIN_AGE = @@REAP_MIN_AGE@@


def sh(cmd, timeout=600):
    return subprocess.run(cmd, shell=True, text=True, capture_output=True, timeout=timeout)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def fail(msg):
    print("__BRIDGE_ERROR__", msg)
    raise SystemExit(1)


def assert_cpu():
    # allocate_runtime(token, "") 会复用账号上已存在的 runtime；如果账号还挂着
    # 一个 GPU runtime，得到的仍然是 GPU。lease 的语义是 CPU，必须在这里拒绝，
    # 而不是在 GPU 上悄悄跑起来。
    if shutil.which("nvidia-smi") or os.path.exists("/usr/local/nvidia"):
        fail("分配到的 runtime 带 GPU；CPU lease 要求 accelerator=''"
             "（该账号可能仍有 GPU runtime 占用，先释放/换账号）")


# 1) Colab 自带的 Node 在 /tools/node/bin，但 bridge 的 PATH 是硬编码的，
#    不包含该目录；pi 的 shebang 是 /usr/bin/env node，所以必须暴露到 /usr/local/bin。
def expose_node():
    os.makedirs("/usr/local/bin", exist_ok=True)
    for tool in ("node", "npm", "npx"):
        src = os.path.join("/tools/node/bin", tool)
        dst = os.path.join("/usr/local/bin", tool)
        if os.path.exists(src) and not os.path.lexists(dst):
            try:
                os.symlink(src, dst)
            except OSError:
                pass
    node = "/usr/local/bin/node"
    if not os.path.exists(node):
        return ""
    # Node 没有 print()；用 --version 并去掉前缀 v（install_pi 期望 22.23.4）。
    r = sh("/usr/local/bin/node --version", timeout=30)
    return (r.stdout or "").strip().lstrip("v")


def ensure_bridge():
    if os.path.exists(BRIDGE_BIN) and BRIDGE_SHA and sha256_file(BRIDGE_BIN) == BRIDGE_SHA:
        return "cached"
    if not BRIDGE_URL:
        fail("bridge 未安装且没有配置下载地址（admin 用 --bridge-bin/--bridge-url）")
    os.makedirs(os.path.dirname(BRIDGE_BIN), exist_ok=True)
    tmp = BRIDGE_BIN + ".tmp"
    # Cloudflare 对默认的 Python-urllib UA 返回 403（error code: 1010），
    # 必须显式声明 UA，否则 bootstrap 下载 bridge 必然失败。
    req = urllib.request.Request(BRIDGE_URL, headers={"User-Agent": "bridge-executor/2.0"})
    try:
        with urllib.request.urlopen(req, timeout=300) as resp, open(tmp, "wb") as f:
            shutil.copyfileobj(resp, f)
    except Exception as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        fail("下载 bridge 失败：%s: %s" % (type(exc).__name__, exc))
    got = sha256_file(tmp)
    if BRIDGE_SHA and got != BRIDGE_SHA:
        os.unlink(tmp)
        fail("bridge sha256 不匹配：期望 %s，实际 %s" % (BRIDGE_SHA, got))
    os.chmod(tmp, 0o755)
    os.replace(tmp, BRIDGE_BIN)
    return "downloaded"


def _download(url):
    req = urllib.request.Request(url, headers={"User-Agent": "bridge-executor/2.0"})
    with urllib.request.urlopen(req, timeout=600) as resp:
        return resp.read()


def _artifact_marker(name):
    safe = "".join(c if (c.isalnum() or c in "._-") else "_" for c in str(name))[:80]
    return os.path.join(os.path.dirname(ARTIFACT_MANIFEST),
                        (safe or "artifact") + ".sha256")


def _valid_sha(sha):
    return len(sha) == 64 and all(c in "0123456789abcdef" for c in sha.lower())


def _write_marker(name, sha):
    d = os.path.dirname(ARTIFACT_MANIFEST)
    os.makedirs(d, mode=0o700, exist_ok=True)
    tmp = _artifact_marker(name) + ".tmp"
    with open(tmp, "w") as f:
        f.write(sha + "\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, _artifact_marker(name))


def _marker_matches(name, sha):
    try:
        with open(_artifact_marker(name)) as f:
            return bool(sha) and f.read().strip().lower() == sha.lower()
    except OSError:
        return False


def _install_file(src, dest):
    os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
    tmp = dest + ".tmp"
    shutil.copyfile(src, tmp)
    os.chmod(tmp, 0o755)
    os.replace(tmp, dest)


def _install_tar(tar_path, dest_dir, members):
    """只取清单里点名的成员，按 basename 落盘；不做 extractall（避免路径穿越）。"""
    os.makedirs(dest_dir, mode=0o700, exist_ok=True)
    wanted = {os.path.basename(m) for m in members}
    found = set()
    with tarfile.open(tar_path, "r:gz") as tf:
        for m in tf.getmembers():
            base = os.path.basename(m.name)
            if base not in wanted or not m.isfile():
                continue
            src = tf.extractfile(m)
            if src is None:
                continue
            dest = os.path.join(dest_dir, base)
            tmp = dest + ".tmp"
            with open(tmp, "wb") as out:
                shutil.copyfileobj(src, out)
            os.chmod(tmp, 0o755)
            os.replace(tmp, dest)
            found.add(base)
    missing = wanted - found
    if missing:
        raise RuntimeError("tar 缺少成员: " + ",".join(sorted(missing)))


def ensure_artifact(a):
    """确保一个工件存在；返回状态字符串（cached/cache-hit/downloaded/error...）。

    缓存按**内容 sha256** 寻址：同一份二进制/包无论被多少个 lease 安装，
    磁盘上只留一份。没有预置 sha 的工件下载后算一次，把结果写进清单缓存路径，
    后续仍按内容寻址复用。
    """
    name = str(a.get("name") or "").strip()
    if not name:
        return "skip:no-name"
    url = str(a.get("url") or "").strip()
    expected = str(a.get("sha256") or "").strip().lower()
    kind = str(a.get("kind") or "file").strip().lower()
    if not expected:
        # 清单没写 sha 时，用第一次下载后写入 marker 的 sha 做 TOFU 校验：
        # 后续复用缓存，上游内容变了也不会被静默替换。
        try:
            with open(_artifact_marker(name)) as f:
                expected = f.read().strip().lower()
        except OSError:
            expected = ""
    if expected and not _valid_sha(expected):
        return "error:bad-sha"
    try:
        if kind == "tar":
            dest_dir = str(a.get("dest_dir") or "")
            members = [str(x) for x in (a.get("members") or [])]
            if not dest_dir or not members:
                return "error:bad-manifest"
            if expected and _marker_matches(name, expected):
                return "cached"
            cache_file = os.path.join(ARTIFACT_CACHE, "sha256", expected) if expected else ""
            got = expected
            if cache_file and os.path.exists(cache_file) and sha256_file(cache_file) == expected:
                _install_tar(cache_file, dest_dir, members)
                _write_marker(name, expected)
                return "cache-hit"
            data = _download(url)
            got = hashlib.sha256(data).hexdigest()
            if expected and got != expected:
                return "sha-mismatch"
            cache_file = os.path.join(ARTIFACT_CACHE, "sha256", got)
            os.makedirs(os.path.dirname(cache_file), mode=0o700, exist_ok=True)
            tmp = cache_file + ".tmp"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, cache_file)
            _install_tar(cache_file, dest_dir, members)
            _write_marker(name, got)
            return "downloaded"

        dest = str(a.get("dest") or "")
        if not dest:
            return "error:bad-manifest"
        if expected and os.path.exists(dest) and sha256_file(dest) == expected:
            _write_marker(name, expected)
            return "cached"
        cache_file = os.path.join(ARTIFACT_CACHE, "sha256", expected) if expected else ""
        if cache_file and os.path.exists(cache_file) and sha256_file(cache_file) == expected:
            _install_file(cache_file, dest)
            _write_marker(name, expected)
            return "cache-hit"
        data = _download(url)
        got = hashlib.sha256(data).hexdigest()
        if expected and got != expected:
            return "sha-mismatch"
        cache_file = os.path.join(ARTIFACT_CACHE, "sha256", got)
        os.makedirs(os.path.dirname(cache_file), mode=0o700, exist_ok=True)
        tmp = cache_file + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, cache_file)
        _install_file(cache_file, dest)
        _write_marker(name, got)
        return "downloaded"
    except Exception as exc:
        required = bool(a.get("required"))
        state = "error:" + type(exc).__name__ + ": " + str(exc)[:160]
        return ("required-" + state) if required else state


def ensure_artifacts():
    """按清单安装工件并更新 manifest；单个失败不阻断 bridge/pi。"""
    doc = {"version": 1, "updated": int(time.time()), "artifacts": {}}
    try:
        with open(ARTIFACT_MANIFEST) as f:
            old = json.load(f)
        if isinstance(old, dict) and isinstance(old.get("artifacts"), dict):
            doc["artifacts"] = old["artifacts"]
    except Exception:
        pass
    required_errors = []
    for a in ARTIFACTS or []:
        name = str(a.get("name") or "")
        state = ensure_artifact(a)
        doc["artifacts"][name] = {
            "status": state,
            "sha256": str(a.get("sha256") or ""),
            "url": str(a.get("url") or ""),
            "updated": int(time.time()),
        }
        if state.startswith("required-"):
            required_errors.append(name + ":" + state)
    try:
        os.makedirs(os.path.dirname(ARTIFACT_MANIFEST), mode=0o700, exist_ok=True)
        tmp = ARTIFACT_MANIFEST + ".tmp"
        with open(tmp, "w") as f:
            json.dump(doc, f, indent=2, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, ARTIFACT_MANIFEST)
    except OSError:
        pass
    if required_errors:
        fail("必需工件安装失败: " + "; ".join(required_errors))
    return {k: v.get("status") for k, v in doc["artifacts"].items()}


def cleanup_stale():
    """回收 lease 自己产生的临时物；不碰会话数据和用户文件。

    Colab 的本地 reaper 够不到这里，adapter/shim 的临时 env 文件在
    SIGKILL 后不会自己消失。只删“我们命名空间里、超过 TTL”的文件。
    """
    now = time.time()
    removed = 0
    rules = [
        ("/tmp/.acp-env", 24 * 3600, ".env"),
        (ARTIFACT_CACHE, 3600, ".tmp"),
        (os.path.join(ARTIFACT_CACHE, "sha256"), 3600, ".tmp"),
        (os.path.dirname(ARTIFACT_MANIFEST), 3600, ".tmp"),
    ]
    for d, ttl, suffix in rules:
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for name in names:
            if suffix and not name.endswith(suffix):
                continue
            p = os.path.join(d, name)
            try:
                if os.path.isfile(p) and now - os.path.getmtime(p) > ttl:
                    os.unlink(p)
                    removed += 1
            except OSError:
                pass
    # 内容寻址缓存本身由 `bridge artifacts gc` 按清单/TTL 统一回收；
    # bootstrap 只清自己的 .tmp，避免和 bridge 的 KEEP 集合打架。
    # npm 缓存：只清超过 24h 的 tmp/临时目录，不碰正式 cache 索引。
    dir_rules = [
        (os.path.expanduser("~/.npm/_cacache/tmp"), "", 24 * 3600),
        ("/tmp", "npm-", 24 * 3600),
    ]
    for d, prefix, ttl in dir_rules:
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for name in names:
            if prefix and not name.startswith(prefix):
                continue
            p = os.path.join(d, name)
            try:
                if os.path.isdir(p) and now - os.path.getmtime(p) > ttl:
                    shutil.rmtree(p, ignore_errors=True)
                    removed += 1
            except OSError:
                pass
    return removed


def _proc_ppid(pid):
    try:
        with open("/proc/%d/stat" % pid) as f:
            raw = f.read()
        # comm 可能包含空格/括号，取最后一个 ')' 之后的 state/ppid。
        rest = raw[raw.rfind(")") + 2:].split()
        return int(rest[1])
    except Exception:
        return 0


def _proc_age(pid):
    try:
        return time.time() - os.path.getmtime("/proc/%d" % pid)
    except OSError:
        return 0.0


def reap_orphans():
    """回收“父进程已退出”的旧 adapter/CLI；默认只观察。

    只认已知 basename（claude-agent-acp / pi-acpinator，或 /acp-bun/ 下的
    claude），且要求 PPID=1、存活超过 REAP_MIN_AGE。正在被 serve/session
    管理的进程父进程不是 1，不会被碰。BRIDGE_REAP=0 可完全关闭。
    """
    if str(os.environ.get("BRIDGE_REAP", "1")).lower() in ("0", "false", "off", "no"):
        return {"skipped": True, "count": 0, "victims": []}
    known = {"claude-agent-acp", "pi-acpinator"}
    victims = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        entries = []
    me = os.getpid()
    for ent in entries:
        if not ent.isdigit():
            continue
        pid = int(ent)
        if pid == me:
            continue
        try:
            with open("/proc/%d/cmdline" % pid, "rb") as f:
                raw = f.read()
        except OSError:
            continue
        argv = [x.decode("utf-8", "replace") for x in raw.split(b"\0") if x]
        if not argv:
            continue
        base = os.path.basename(argv[0])
        hit = base in known or (
            base == "claude" and any("/acp-bun/" in a for a in argv))
        if not hit:
            continue
        if _proc_ppid(pid) != 1:
            continue
        age = _proc_age(pid)
        if age < REAP_MIN_AGE:
            continue
        victims.append({"pid": pid, "name": base, "age_s": int(age)})
    if REAP_ENFORCE and victims:
        for v in victims:
            try:
                os.kill(v["pid"], signal.SIGTERM)
            except OSError:
                pass
        time.sleep(2)
        for v in victims:
            try:
                os.kill(v["pid"], signal.SIGKILL)
            except OSError:
                pass
    return {"enforce": bool(REAP_ENFORCE), "count": len(victims),
            "victims": victims}


def ensure_links():
    """按清单创建 path_map 兼容链接（如 /home/collin/bridge -> /work/bridge）。

    只处理“路径不存在”或“已是软链”两种情况：真实目录/文件一律不覆盖，
    避免把执行端已有内容替换掉。返回本轮的创建/修正数量。
    """
    made = 0
    for link in LINKS or []:
        path = str(link.get("path") or "")
        target = str(link.get("target") or "")
        if not path.startswith("/") or not target.startswith("/"):
            continue
        try:
            parent = os.path.dirname(path)
            if parent:
                os.makedirs(parent, mode=0o700, exist_ok=True)
            if os.path.islink(path):
                if os.readlink(path) == target:
                    continue
                os.unlink(path)
            elif os.path.exists(path):
                continue
            os.symlink(target, path)
            made += 1
        except OSError:
            pass
    return made


def install_pi(node_version):
    if not PI_ENABLED:
        return ""
    if not node_version:
        return "no-node"
    try:
        major, minor = [int(x) for x in node_version.split(".")[:2]]
    except ValueError:
        return "bad-node-version"
    if (major, minor) < (22, 19):
        return "node-too-old:%s" % node_version
    npm = "/usr/local/bin/npm"
    if not os.path.exists(npm):
        return "no-npm"
    pi = "/usr/local/bin/pi"
    # 幂等：版本一致就不跑 npm。npm i -g 每次都会重写 node_modules，
    # 在 2 vCPU 的 Colab 上要几十秒，且会让正在跑的会话短暂看到半装的包。
    if PI_VERSION and os.path.exists(pi):
        r = sh("env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp %s --version" % pi,
               timeout=60)
        have = (r.stdout or r.stderr or "").strip()
        if r.returncode == 0 and have == PI_VERSION:
            return "cached:" + have
    r = sh("%s i -g --prefix /usr/local %s" % (npm, PI_PACKAGE), timeout=600)
    if r.returncode != 0:
        return "npm-failed"
    agent_dir = "/tmp/.pi/agent"
    os.makedirs(agent_dir, mode=0o700, exist_ok=True)
    os.chmod(agent_dir, 0o700)
    if not os.path.exists(pi):
        return "pi-missing"
    # 用 bridge 执行端真正会用到的 PATH 验证，避免“交互式能跑、执行端找不到”。
    r = sh("env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp %s --version" % pi, timeout=60)
    return (r.stdout or r.stderr or "").strip()[:80] if r.returncode == 0 else "pi-exec-failed"


def kill_old():
    # 列表形式调 pkill（不用 shell）：NAME 即便含元字符也不会被解释；
    # 另有 LeaseConfig.__post_init__ 的白名单做第一道防线。
    subprocess.run(["pkill", "-f", "bridge serve .* -name " + NAME],
                   capture_output=True, text=True, timeout=30)
    try:
        if os.path.exists(PIDFILE):
            os.unlink(PIDFILE)
    except OSError:
        pass
    time.sleep(0.5)


def ensure_roots():
    """确保 -roots 里的目录真实存在。

    Colab 只有 /content，没有 /work；控制面 path_map 默认把 /home/collin
    映射到 /work，缺这个目录时 `bridge exec -cwd /home/collin` 会直接
    400（cwd not a directory）。root 用户可以直接 mkdir。
    """
    for root in str(ROOTS or "").split(","):
        root = root.strip()
        if not root:
            continue
        try:
            os.makedirs(root, exist_ok=True)
        except OSError:
            pass


def start_bridge():
    args = [BRIDGE_BIN, "serve", "-connect", RELAY, "-name", NAME,
            "-roots", ROOTS, "-max-jobs", str(MAX_JOBS),
            "-max-sessions", str(MAX_SESSIONS), "-session-idle", SESSION_IDLE,
            "-session-mem-mb", str(SESSION_MEM_MB),
            "-timeout", TIMEOUT, "-session-detach-grace", DETACH_GRACE]
    env = os.environ.copy()
    env["BRIDGE_TOKEN"] = RELAY_TOKEN
    # 运行时租约：执行端 /v1/health 会把它自报给控制面，调度器据此做
    # "临期排空 / runtime 换代后作废旧 affinity"。这里只有元数据，没有 token。
    env["BRIDGE_RUNTIME_KIND"] = "colab"
    env["BRIDGE_RUNTIME_ID"] = str(RUNTIME_ID or "")
    env["BRIDGE_LEASE_STATUS"] = "active"
    if LEASE_EXPIRES:
        env["BRIDGE_LEASE_EXPIRES_AT"] = str(int(LEASE_EXPIRES))
    env["BRIDGE_ACCELERATOR"] = str(ACCELERATOR or "CPU")
    # 绝不把 token 放进 argv（ps 可见）；env 只对 root 可读。
    os.makedirs(os.path.dirname(LOG) or "/tmp", exist_ok=True)
    with open(LOG, "ab", buffering=0) as log:
        p = subprocess.Popen(args, env=env, stdout=log, stderr=subprocess.STDOUT,
                             stdin=subprocess.DEVNULL, start_new_session=True,
                             close_fds=True)
    with open(PIDFILE, "w") as f:
        f.write(str(p.pid))
    time.sleep(2.0)
    if p.poll() is not None:
        tail = ""
        try:
            tail = open(LOG, "r", errors="replace").read()[-800:]
        except OSError:
            pass
        fail("bridge serve 启动后立即退出 rc=%s log=%s" % (p.returncode, tail))
    return p.pid


assert_cpu()
node_version = expose_node()
bridge_state = ensure_bridge()
ensure_roots()
links_made = ensure_links()
artifact_state = ensure_artifacts()
cleaned = cleanup_stale()
reap_state = reap_orphans()
pi_version = install_pi(node_version)
kill_old()
pid = start_bridge()
print("__BRIDGE_PID__", pid)
print("__BRIDGE_NODE__", node_version or "none")
print("__BRIDGE_PI__", pi_version or "none")
print("__BRIDGE_STATE__", bridge_state)
print("__BRIDGE_ARTIFACTS__", json.dumps(artifact_state, sort_keys=True))
print("__BRIDGE_LINKS__", links_made)
print("__BRIDGE_CLEANUP__", cleaned)
print("__BRIDGE_REAP__", json.dumps(reap_state, sort_keys=True))
print("__BRIDGE_BOOTSTRAP__ ok")
'''

_KILL_TEMPLATE = r'''
import os, signal, subprocess, time
NAME = @@NAME@@
PIDFILE = @@PIDFILE@@
pids = []
try:
    with open(PIDFILE) as f:
        pids.append(int(f.read().strip()))
except Exception:
    pass
try:
    out = subprocess.run(["pgrep", "-f", "bridge serve .* -name " + NAME],
                         capture_output=True, text=True, timeout=10).stdout
    pids += [int(x) for x in out.split() if x.strip().isdigit()]
except Exception:
    pass
for pid in sorted(set(pids)):
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
time.sleep(0.5)
for pid in sorted(set(pids)):
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
try:
    os.unlink(PIDFILE)
except OSError:
    pass
print("__BRIDGE_KILLED__", len(set(pids)))
'''

_PROBE_TEMPLATE = r'''
import json, subprocess
NAME = @@NAME@@
r = subprocess.run(["pgrep", "-af", "bridge serve .* -name " + NAME],
                   capture_output=True, text=True, timeout=15)
print("__BRIDGE_PROBE__", json.dumps({"alive": r.returncode == 0,
                                      "output": (r.stdout or "")[-300:]}))
'''


def _quote(value: Any) -> str:
    """替换进 bootstrap 的字面量：用 Python repr，token 里即便有引号也安全。"""
    return repr(value)


def _render(template: str, values: dict[str, Any]) -> str:
    out = template
    for key, value in values.items():
        out = out.replace("@@" + key + "@@", _quote(value))
    return out


def build_bootstrap(cfg: LeaseConfig, relay_token: str, lease_id: str = "",
                    expires_at: float | None = None) -> str:
    """生成 Colab 侧执行的 Python。**只在内存里存在，不落 state/日志。**

    ``relay_token`` 是 bridge relay 的共享密钥（与 relay 的 RELAY_TOKEN 一致），
    不是 Colab 账号的 OAuth token。账号 token 只用于 allocate/execute API。
    """
    manifest = (load_artifacts(cfg.artifacts_path) if cfg.artifacts_enabled
                else {"cache_dir": DEFAULT_ARTIFACT_CACHE,
                      "manifest_path": DEFAULT_ARTIFACT_MANIFEST,
                      "artifacts": [], "links": []})
    return _render(_BOOTSTRAP_TEMPLATE, {
        "BRIDGE_URL": cfg.bridge_url,
        "BRIDGE_SHA": cfg.bridge_sha256,
        "BRIDGE_BIN": cfg.bridge_install_path,
        "RELAY": cfg.relay_url,
        "NAME": cfg.name,
        "ROOTS": cfg.roots,
        "MAX_JOBS": cfg.max_jobs,
        "MAX_SESSIONS": cfg.max_sessions,
        "SESSION_MEM_MB": cfg.session_mem_mb,
        "SESSION_IDLE": cfg.session_idle,
        "TIMEOUT": cfg.timeout,
        "DETACH_GRACE": cfg.detach_grace,
        "LOG": cfg.log_path,
        "PIDFILE": cfg.pid_path,
        "RELAY_TOKEN": relay_token,
        "PI_PACKAGE": cfg.pi_package,
        "PI_ENABLED": bool(cfg.pi_enabled),
        "PI_VERSION": _pi_version_from_package(cfg.pi_package),
        "ARTIFACT_CACHE": manifest["cache_dir"],
        "ARTIFACT_MANIFEST": manifest["manifest_path"],
        "ARTIFACTS": manifest["artifacts"],
        "LINKS": manifest.get("links") or [],
        "REAP_ENFORCE": bool(cfg.reap_enforce),
        "REAP_MIN_AGE": int(cfg.reap_min_age_s),
        "RUNTIME_ID": lease_id,
        "LEASE_EXPIRES": int(expires_at or 0),
        "ACCELERATOR": cfg.display_accelerator,
    })


def build_kill_script(cfg: LeaseConfig) -> str:
    return _render(_KILL_TEMPLATE, {"NAME": cfg.name, "PIDFILE": cfg.pid_path})


def build_probe_script(cfg: LeaseConfig) -> str:
    return _render(_PROBE_TEMPLATE, {"NAME": cfg.name})


# —— 租约管理器 ——

class LeaseManager:
    """状态机 + 持久化 + 后台线程。所有远端副作用都可注入。"""

    def __init__(
        self,
        store: Any,
        *,
        token_for: Callable[[str], str],
        relay_token: str = "",
        config: LeaseConfig | None = None,
        allocate: Callable[..., dict[str, Any]] | None = None,
        start_keepalive: Callable[[str, str], Any] | None = None,
        create_session: Callable[[str, str], str] | None = None,
        execute_code: Callable[..., tuple] | None = None,
        unassign: Callable[[str, str], Any] | None = None,
        workspace_fetch: Callable[[], bytes] | None = None,
        now: Callable[[], float] | None = None,
    ) -> None:
        self.store = store
        self.token_for = token_for
        # bridge relay 的共享密钥，和 Colab 账号 OAuth token 是两回事。
        self.relay_token = relay_token or ""
        self.cfg = config or LeaseConfig()
        self.allocate = allocate or default_allocate
        self.start_keepalive = start_keepalive or default_start_keepalive
        self._custom_start_keepalive = start_keepalive is not None
        self.create_session = create_session or default_create_session
        self.execute_code = execute_code or default_execute_code
        self.unassign = unassign or default_unassign
        self.workspace_fetch = (
            workspace_fetch
            or (lambda: default_workspace_fetch(self.cfg.workspace_exec_host)))
        self.now = now or time.time
        self._lock = threading.RLock()
        self._live: dict[str, dict[str, Any]] = {}
        self._threads: set[threading.Thread] = set()
        #: 每个租约一个取消事件：stop 与 bootstrap 并发时，bootstrap 必须在
        #: 远端进程启动前/后看到它，不能把已停止的租约重新写成 active。
        self._cancel: dict[str, threading.Event] = {}
        self._publish_lock = threading.Lock()
        self._stopping: set[str] = set()
        self._stop = threading.Event()
        self._monitor: threading.Thread | None = None
        self._probing: set[str] = set()

    # —— 查询 ——

    def list(self) -> list[dict[str, Any]]:
        return self.store.leases()

    def get(self, lease_id: str) -> dict[str, Any]:
        rec = self.store.find_lease(lease_id)
        if rec is None:
            raise LeaseNotFound(f"没有这个租约：{lease_id}", "lease_not_found")
        return rec

    def holding_slugs(self) -> set[str]:
        return {r["account"] for r in self.store.leases()
                if r.get("status") in HOLDING_STATUSES and r.get("account")}

    def _nbh(self, account: str) -> str:
        return notebook_hash_for(account, self.cfg.name)

    def _holding_for(self, account: str) -> dict[str, Any] | None:
        for rec in self.store.leases():
            if rec.get("account") == account and rec.get("status") in HOLDING_STATUSES:
                return rec
        return None

    # —— 线程 ——

    def _spawn(self, target: Callable[..., Any], *args: Any) -> threading.Thread:
        t = threading.Thread(target=target, args=args, daemon=True,
                             name=f"lease-{target.__name__}")
        with self._lock:
            self._threads.add(t)
        t.start()
        return t

    def _forget(self, t: threading.Thread) -> None:
        with self._lock:
            self._threads.discard(t)

    # —— 公开状态发布 ——

    def _update(self, lease_id: str, **fields: Any) -> dict[str, Any] | None:
        """所有租约状态变更都走这里，保证 bridge 侧的公开视图不会滞后。"""
        rec = self.store.update_lease(lease_id, **fields)
        self._publish()
        return rec

    def _update_if(self, lease_id: str, expected: str, **fields: Any) -> dict[str, Any] | None:
        """条件状态迁移；返回 None 说明另一个线程已经改了状态（例如 stop 赢了）。"""
        rec = self.store.update_lease_if(lease_id, expected, **fields)
        self._publish()
        return rec

    def _cancel_event(self, lease_id: str) -> threading.Event | None:
        with self._lock:
            return self._cancel.get(lease_id)

    def _kill_remote(self, proxy_url: str, proxy_token: str, kernel_id: str,
                     token: str, endpoint: str) -> None:
        """取消竞态兜底：bootstrap 已经拉起远端 serve 时，stop 可能已经错过了它。"""
        if not kernel_id:
            return
        try:
            self.execute_code(proxy_url, proxy_token, kernel_id,
                              build_kill_script(self.cfg), timeout=60,
                              access_token=token, endpoint=endpoint)
        except Exception:  # noqa: BLE001 — 清理失败只影响远端进程，不能改租约状态
            pass

    def _abort_bootstrap(self, lease_id: str, keepalive: Any, token: str,
                         endpoint: str, *, unassign_runtime: bool) -> None:
        """bootstrap 发现自己被取消后的收尾：停续命、清 live、按需释放 runtime。"""
        if keepalive is not None:
            try:
                keepalive.set()
            except Exception:  # noqa: BLE001
                pass
        with self._lock:
            self._live.pop(lease_id, None)
        if unassign_runtime and token and endpoint:
            try:
                self.unassign(token, endpoint)
            except Exception:  # noqa: BLE001
                pass

    def _publish(self) -> None:
        """把非敏感租约元数据原子写到 cfg.state_file。

        bridge 调度器据此判断"租约是否 active / 还剩多久 / 是否该排空"。
        绝不写 token、proxy_token、OAuth 账号密码；异常也只影响这个只读视图，
        不能让租约本身失败。
        """
        path = str(getattr(self.cfg, "state_file", "") or "")
        if not path:
            return
        backend = str(getattr(self.cfg, "state_backend", "") or self.cfg.name)
        rows = []
        for rec in self.store.leases():
            rows.append({
                "backend": backend,
                "account": rec.get("account") or "",
                "id": rec.get("id") or "",
                "status": rec.get("status") or "",
                "accelerator": rec.get("accelerator") or "",
                # degraded 是独立布尔字段（不是 status 值）：bridge 看到它只停
                # 接新会话，不影响已有会话接续；status 仍为 active 才能继续探活。
                "degraded": bool(rec.get("degraded")),
                "rotation": rec.get("rotation") or "",
                "rotated_from": rec.get("rotated_from") or "",
                "rotated_from_endpoint": rec.get("rotated_from_endpoint") or "",
                "probe_failures": int(rec.get("probe_failures") or 0),
                "last_probe_at": int(rec.get("last_probe_at") or 0),
                "last_error": (rec.get("error") or "")[:MAX_ERROR_CHARS],
                "lost_reason": rec.get("lost_reason") or "",
                "endpoint": rec.get("endpoint") or "",
                # bridge 侧按 int64 解析（docs/LEASE-ROTATION.md §7.1）；浮点
                # 时间戳会让 Go 的 encoding/json 直接拒绝整个文件。
                "expires_at": int(rec.get("expires_at") or 0),
                "started": int(rec.get("started") or 0),
                "updated": int(rec.get("updated") or 0),
                "role": rec.get("role") or "",
                "draining": bool(rec.get("draining")),
                "unassigned": bool(rec.get("unassigned")),
            })
        doc = {"version": 1, "updated": int(self.now()), "leases": rows}
        # _publish 会被 bootstrap / stop / probe 多个线程同时调用；共用
        # pid-only 临时文件会让两次写互相截断，最终 replace 一份半截 JSON。
        with self._publish_lock:
            try:
                target = Path(path).expanduser()
                target.parent.mkdir(parents=True, exist_ok=True)
                os.chmod(target.parent, 0o700)
                tmp = target.with_name(
                    f".{target.name}.tmp{os.getpid()}-{threading.get_ident()}")
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                try:
                    with os.fdopen(fd, "w") as f:
                        json.dump(doc, f, ensure_ascii=False, indent=2,
                                  allow_nan=False)
                        f.flush()
                        os.fsync(f.fileno())
                    os.replace(tmp, target)
                finally:
                    try:
                        tmp.unlink()
                    except OSError:
                        pass
            except (OSError, ValueError):
                # 公开视图写失败不能影响租约本身；ValueError 只会来自
                # 非有限数（旧记录），宁可本轮不发布也不写坏契约文件。
                pass

    # —— 创建 ——

    def create(self, account: str, *, ttl_s: float | None = None,
               async_: bool = True) -> dict[str, Any]:
        account = (account or "").strip()
        if not account:
            raise LeaseError("必须指定账号", "invalid_account")
        if not self.relay_token:
            raise LeaseError(
                "未配置执行端 relay token（admin --relay-token-file，"
                "必须与 relay 的 RELAY_TOKEN 一致）", "relay_token_missing")
        ttl = self.cfg.ttl_s if ttl_s is None else ttl_s
        if ttl is not None:
            ttl = float(ttl)
            # NaN/inf 会让 expires_at 永远不满足 now >= expires，监控永远不回收。
            if not math.isfinite(ttl):
                raise LeaseError("ttl_s 必须是有限数", "bad_ttl")
            if ttl <= 0:
                ttl = None
        lease_id = uuid.uuid4().hex[:12]
        now = self.now()
        rec = {
            "id": lease_id,
            "account": account,
            "status": LEASE_STARTING,
            "accelerator": self.cfg.display_accelerator,
            "name": self.cfg.name,
            "created": now,
            "updated": now,
            "started": None,
            "finished": None,
            "expires_at": (now + ttl) if ttl else None,
            "endpoint": None,
            "pid": None,
            "log": self.cfg.log_path,
            "bridge_sha256": self.cfg.bridge_sha256,
            "pi_version": None,
            "node_version": None,
            "error": None,
            "reason": None,
            "recovered": False,
            "degraded": False,
            "probe_failures": 0,
            "rotation": None,
            "rotated_from": None,
            "rotated_from_endpoint": None,
            "lost_reason": None,
            "last_probe_at": None,
            "unassigned": False,
        }
        # check-then-add 必须原子：两个并发 POST /api/leases 否则都能通过
        # _holding_for，给同一个账号建两个租约、抢同一个 runtime 槽位。
        with self._lock:
            if self._holding_for(account):
                raise LeaseConflict(f"账号 {account} 已经被一个租约占用", "lease_conflict")
            self._cancel[lease_id] = threading.Event()
            try:
                self.store.add_lease(rec)
            except Exception:
                self._cancel.pop(lease_id, None)
                raise
        self._publish()
        if async_:
            self._spawn(self._bootstrap, lease_id, account)
        else:
            self._bootstrap(lease_id, account)
        return self.get(lease_id)

    def ensure(self, account: str, *, ttl_s: float | None = None,
               async_: bool = True) -> tuple[dict[str, Any], bool]:
        """幂等创建：已有 starting/active 租约直接复用，返回 (rec, created)。

        用于「提交任务前确保执行端在线」：cron/keepalive 可以反复调用，
        不会每次新开 runtime。stopping 的租约仍占着账号槽位，不能在这里
        重建（会与正在收尾的 kill/keepalive 抢同一台 runtime）。
        """
        account = (account or "").strip()
        if not account:
            raise LeaseError("必须指定账号", "invalid_account")
        existing = self._holding_for(account)
        if existing is not None:
            if existing.get("status") in (LEASE_STARTING, LEASE_ACTIVE):
                return existing, False
            raise LeaseConflict(
                f"账号 {account} 的租约正在 {existing.get('status')}，不能重建",
                "lease_conflict")
        try:
            return self.create(account, ttl_s=ttl_s, async_=async_), True
        except LeaseConflict:
            # 并发 ensure：另一个调用先创建成功，复用它的结果。
            existing = self._holding_for(account)
            if existing is not None:
                return existing, False
            raise

    def _start_keepalive(self, token: str, endpoint: str, account: str) -> Any:
        """默认用会刷新 token 的实现；测试注入的 start_keepalive 原样沿用。"""
        if self._custom_start_keepalive:
            return self.start_keepalive(token, endpoint)
        return refreshing_start_keepalive(self.token_for, account, endpoint)

    def sync_workspace(self, lease_id: str) -> bool:
        """新租约就绪后：把执行端最新 /work/newapi 推到 Colab runtime。

        同步失败返回 False（记日志，不阻塞租约）。分片 base64 经
        execute_code 写入远端，再解码解压到 /work/newapi。只在 bootstrap
        成功后由后台线程调用；此时租约已是 active、还没有会话在上面跑，
        覆盖是安全的。_recover 不调它（同一 runtime，/work 还在）。
        """
        live = dict(self._live.get(lease_id) or {})
        kernel_id = live.get("kernel_id") or ""
        if not kernel_id:
            logger.warning("workspace_sync_skip lease_id=%s reason=no-kernel",
                           lease_id)
            return False
        try:
            blob = self.workspace_fetch()
        except Exception as exc:  # noqa: BLE001
            logger.warning("workspace_sync_failed lease_id=%s stage=fetch error=%s",
                           lease_id, type(exc).__name__)
            return False
        b64 = base64.b64encode(blob).decode("ascii")
        chunk = int(getattr(self.cfg, "workspace_chunk_chars", WORKSPACE_CHUNK_CHARS)
                    or WORKSPACE_CHUNK_CHARS)
        proxy_url = live.get("proxy_url") or ""
        proxy_token = live.get("proxy_token") or ""
        token = live.get("token") or ""
        endpoint = live.get("endpoint") or ""
        try:
            self.execute_code(
                proxy_url, proxy_token, kernel_id,
                "open('/tmp/newapi-sync.tar.gz.b64','w').close()\n"
                "print('__WORKSPACE_SYNC__ init')",
                timeout=60, access_token=token, endpoint=endpoint)
            for i in range(0, len(b64), chunk):
                part = b64[i:i + chunk]
                code = (f"open('/tmp/newapi-sync.tar.gz.b64','a').write({part!r})\n"
                        f"print('__WORKSPACE_SYNC__ chunk {i // chunk}')")
                _o, _e, rc = self.execute_code(
                    proxy_url, proxy_token, kernel_id, code,
                    timeout=120, access_token=token, endpoint=endpoint)
                if rc != 0:
                    raise RuntimeError(f"chunk {i // chunk} rc={rc}")
            done_code = (
                "import base64, tarfile\n"
                "raw = open('/tmp/newapi-sync.tar.gz.b64','rb').read()\n"
                "open('/tmp/newapi-sync.tar.gz','wb').write(base64.b64decode(raw))\n"
                "with tarfile.open('/tmp/newapi-sync.tar.gz','r:gz') as tf:\n"
                "    for m in tf.getmembers():\n"
                "        if m.name.startswith('/') or '..' in m.name.split('/'):\n"
                "            continue\n"
                "        tf.extract(m, '/work')\n"
                "import os\n"
                "os.unlink('/tmp/newapi-sync.tar.gz.b64')\n"
                "os.unlink('/tmp/newapi-sync.tar.gz')\n"
                "print('__WORKSPACE_SYNC__ ok')\n")
            stdout, stderr, rc = self.execute_code(
                proxy_url, proxy_token, kernel_id, done_code,
                timeout=120, access_token=token, endpoint=endpoint)
            if rc != 0:
                raise RuntimeError(
                    f"extract rc={rc} {(stderr or stdout or '')[-200:]}")
            logger.info("workspace_synced lease_id=%s bytes=%d chunks=%d",
                        lease_id, len(blob), (len(b64) + chunk - 1) // chunk)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("workspace_sync_failed lease_id=%s stage=upload error=%s",
                           lease_id, type(exc).__name__)
            return False

    def _sync_workspace_worker(self, lease_id: str) -> None:
        try:
            self.sync_workspace(lease_id)
        finally:
            self._forget(threading.current_thread())

    def _bootstrap(self, lease_id: str, account: str) -> None:
        token = ""
        keepalive = None
        endpoint = ""
        proxy_url = ""
        proxy_token = ""
        kernel_id = ""
        cancel = self._cancel_event(lease_id)
        try:
            rec = self.store.find_lease(lease_id)
            if rec is None or rec.get("status") != LEASE_STARTING:
                return
            token = self.token_for(account)
            assignment = self.allocate(token, self.cfg.accelerator,
                                       notebook_hash=self._nbh(account))
            endpoint = assignment.get("endpoint") or ""
            if not endpoint:
                raise RuntimeError("allocate_runtime 没有返回 endpoint")
            keepalive = self._start_keepalive(token, endpoint, account)
            proxy_url = assignment.get("proxy_url") or ""
            proxy_token = assignment.get("proxy_token") or ""
            with self._lock:
                self._live[lease_id] = {
                    "token": token, "endpoint": endpoint,
                    "proxy_url": proxy_url, "proxy_token": proxy_token,
                    "kernel_id": None, "keepalive": keepalive,
                }
            # stop 可能发生在 allocate / create_session 之间：尽快让出，别再把
            # 一个用户已经取消的 runtime 引导起来。
            if cancel is not None and cancel.is_set():
                self._abort_bootstrap(lease_id, keepalive, token, endpoint,
                                      unassign_runtime=True)
                return
            kernel_id = self.create_session(proxy_url, proxy_token)
            with self._lock:
                if lease_id in self._live:
                    self._live[lease_id]["kernel_id"] = kernel_id
            if cancel is not None and cancel.is_set():
                # 远端 serve 还没启动；释放刚分配的 runtime，避免孤儿。
                self._abort_bootstrap(lease_id, keepalive, token, endpoint,
                                      unassign_runtime=True)
                return
            code = build_bootstrap(self.cfg, self.relay_token, lease_id=lease_id,
                                   expires_at=rec.get("expires_at"))
            stdout, stderr, rc = self.execute_code(
                proxy_url, proxy_token, kernel_id, code,
                timeout=self.cfg.bootstrap_timeout_s,
                access_token=token, endpoint=endpoint)
            if cancel is not None and cancel.is_set():
                self._kill_remote(proxy_url, proxy_token, kernel_id, token, endpoint)
                self._abort_bootstrap(lease_id, keepalive, token, endpoint,
                                      unassign_runtime=False)
                return
            if rc != 0 or _marker(stdout or "", "__BRIDGE_BOOTSTRAP__") != "ok":
                raise RuntimeError("bootstrap 失败：" + _redact(
                    (stderr or stdout or "")[-MAX_ERROR_CHARS:], token, self.relay_token))
            now = self.now()
            # compare-and-set：stop 若已把状态改成 stopping/stopped，这里必须失败，
            # 不能把租约“复活”成 active。远端 serve 已经起来，补一刀 kill。
            updated = self._update_if(
                lease_id, LEASE_STARTING,
                status=LEASE_ACTIVE, endpoint=endpoint, updated=now, started=now,
                pid=_marker(stdout or "", "__BRIDGE_PID__"),
                node_version=_marker(stdout or "", "__BRIDGE_NODE__"),
                pi_version=_marker(stdout or "", "__BRIDGE_PI__"),
                error=None,
            )
            if updated is None:
                self._kill_remote(proxy_url, proxy_token, kernel_id, token, endpoint)
                self._abort_bootstrap(lease_id, keepalive, token, endpoint,
                                      unassign_runtime=False)
                return
            # 新租约就绪：后台同步工作目录（不阻塞，失败不影响租约）。
            if self.cfg.sync_workspace:
                self._spawn(self._sync_workspace_worker, lease_id)
        except Exception as exc:  # noqa: BLE001 — 租约失败必须留下可诊断状态
            if keepalive is not None:
                try:
                    keepalive.set()
                except Exception:  # noqa: BLE001
                    pass
            with self._lock:
                self._live.pop(lease_id, None)
            # 只有仍处于 starting 才记 failed；已被 stop 接管的租约由 stop 收尾。
            self._update_if(
                lease_id, LEASE_STARTING, status=LEASE_FAILED, finished=self.now(),
                updated=self.now(), endpoint=endpoint or None,
                error=_redact(f"{type(exc).__name__}: {exc}", token, self.relay_token))
        finally:
            self._forget(threading.current_thread())

    # —— 停止 ——

    def stop(self, lease_id: str, *, force_unassign: bool = False,
             reason: str = "manual", async_: bool = True) -> dict[str, Any]:
        rec = self.get(lease_id)
        if rec.get("status") in TERMINAL_STATUSES:
            # failed/lost 租约没有 stop 可做，但 force_unassign 仍应生效：
            # 否则调用方以为释放了，实际留下一个孤儿 runtime。
            if (force_unassign and rec.get("endpoint") and not rec.get("unassigned")):
                if async_:
                    self._spawn(self._release_terminal_worker, lease_id)
                else:
                    self._release_terminal(lease_id)
            return self.get(lease_id)
        # 同一租约只允许一个 stop worker；重复 DELETE 不能重复 allocate/kill/unassign。
        # 必须在锁内用**最新状态**再判一次：两个并发 stop 都可能先读到 active，
        # 第一个 worker 很快跑完后把 _stopping 清掉，第二个若只看旧 rec 会再杀一次。
        with self._lock:
            cur = self.store.find_lease(lease_id) or rec
            if (lease_id in self._stopping
                    or cur.get("status") in (LEASE_STOPPING, *TERMINAL_STATUSES)):
                return self.get(lease_id)
            self._stopping.add(lease_id)
            cancel = self._cancel.get(lease_id)
            if cancel is not None:
                cancel.set()
        try:
            self._update(
                lease_id, status=LEASE_STOPPING, reason=reason,
                updated=self.now(), force_unassign=bool(force_unassign))
        except Exception:
            with self._lock:
                self._stopping.discard(lease_id)
            raise
        if async_:
            self._spawn(self._stop_worker, lease_id, bool(force_unassign), reason)
        else:
            self._stop_worker(lease_id, bool(force_unassign), reason)
        return self.get(lease_id)

    def _release_terminal(self, lease_id: str) -> None:
        """对已 failed/lost 的租约做一次 best-effort unassign（只由 force 触发）。"""
        rec = self.store.find_lease(lease_id)
        if rec is None:
            return
        token = ""
        try:
            token = self.token_for(rec.get("account") or "")
            self.unassign(token, rec.get("endpoint") or "")
            self._update(lease_id, unassigned=True, released_at=self.now(),
                         updated=self.now())
        except Exception as exc:  # noqa: BLE001
            self._update(lease_id, release_error=_redact(
                f"{type(exc).__name__}: {exc}", token), updated=self.now())

    def _release_terminal_worker(self, lease_id: str) -> None:
        try:
            self._release_terminal(lease_id)
        finally:
            self._forget(threading.current_thread())

    def _stop_worker(self, lease_id: str, force_unassign: bool, reason: str) -> None:
        token = ""
        endpoint = ""
        cleanup_error = None
        fresh_endpoint = False
        try:
            rec = self.store.find_lease(lease_id)
            if rec is None:
                return
            account = rec.get("account") or ""
            with self._lock:
                live = dict(self._live.get(lease_id) or {})
            token = live.get("token") or (self.token_for(account) if account else "")
            endpoint = live.get("endpoint") or rec.get("endpoint") or ""
            try:
                if not live:
                    assignment = self.allocate(token, self.cfg.accelerator,
                                               notebook_hash=self._nbh(account))
                    endpoint = assignment.get("endpoint") or endpoint
                    if rec.get("endpoint") and endpoint and endpoint != rec.get("endpoint"):
                        # allocate 给了一个新 runtime；它不是我们要杀的那个，
                        # 记下来在 finally 里释放，否则会留一个孤儿 runtime。
                        fresh_endpoint = True
                        raise RuntimeError("账号上已经换成另一个 runtime，旧执行端不可达")
                    live = {"proxy_url": assignment.get("proxy_url") or "",
                            "proxy_token": assignment.get("proxy_token") or "",
                            "kernel_id": None, "keepalive": None,
                            "endpoint": endpoint, "token": token}
                if not live.get("kernel_id"):
                    live["kernel_id"] = self.create_session(
                        live.get("proxy_url") or "", live.get("proxy_token") or "")
                code = build_kill_script(self.cfg)
                stdout, stderr, rc = self.execute_code(
                    live.get("proxy_url") or "", live.get("proxy_token") or "",
                    live.get("kernel_id") or "", code, timeout=60,
                    access_token=token, endpoint=endpoint)
                if rc != 0:
                    raise RuntimeError(
                        f"kill script rc={rc} "
                        f"{_redact((stderr or stdout or '')[-200:], token)}")
            except Exception as exc:  # noqa: BLE001 — 远端进程杀不掉不阻塞状态收尾
                cleanup_error = _redact(f"{type(exc).__name__}: {exc}", token)
            keepalive = live.get("keepalive")
            if keepalive is not None:
                try:
                    keepalive.set()
                except Exception:  # noqa: BLE001
                    pass
            if (fresh_endpoint or force_unassign) and token and endpoint:
                try:
                    self.unassign(token, endpoint)
                except Exception as exc:  # noqa: BLE001
                    cleanup_error = (cleanup_error + "；" if cleanup_error else "") + \
                        _redact(f"unassign: {type(exc).__name__}: {exc}", token)
            self._update(
                lease_id, status=LEASE_STOPPED, finished=self.now(),
                updated=self.now(), endpoint=endpoint or rec.get("endpoint"),
                error=cleanup_error, cleanup_error=cleanup_error)
        except Exception as exc:  # noqa: BLE001
            self._update(
                lease_id, status=LEASE_STOPPED, finished=self.now(),
                updated=self.now(),
                error=_redact(f"{type(exc).__name__}: {exc}", token))
        finally:
            with self._lock:
                self._live.pop(lease_id, None)
                self._cancel.pop(lease_id, None)
                self._stopping.discard(lease_id)
            self._forget(threading.current_thread())

    # —— 重启恢复 / 监控 ——

    def start(self) -> None:
        """admin 启动时调用：后台恢复 active lease，再启动 TTL 监控。

        恢复过程可能要 allocate + create_session（几十秒到 180s）；不能同步
        阻塞 admin 启动。active 租约在 state 里本来就属于 holding，GPU 调度在
        恢复完成前也不会误用该账号。
        """
        self._stop.clear()
        if not (self._monitor and self._monitor.is_alive()):
            self._monitor = threading.Thread(target=self._monitor_loop, daemon=True,
                                             name="lease-monitor")
            self._monitor.start()
        self._spawn(self._restore_all)

    def _restore_all(self) -> None:
        try:
            self.restore()
        except Exception:  # noqa: BLE001 — 单个租约的恢复失败不能拖垮 admin
            pass
        finally:
            self._forget(threading.current_thread())

    def shutdown(self) -> None:
        """admin 退出：只停 keepalive 和监控，不杀远端、不 unassign。"""
        self._stop.set()
        with self._lock:
            lives = list(self._live.values())
        for live in lives:
            keepalive = live.get("keepalive")
            if keepalive is not None:
                try:
                    keepalive.set()
                except Exception:  # noqa: BLE001
                    pass

    def restore(self) -> None:
        for rec in self.store.leases():
            status = rec.get("status")
            if status == LEASE_STOPPING:
                self._stop_worker(rec["id"], bool(rec.get("force_unassign")), "restore")
            elif status == LEASE_STARTING:
                self._update(
                    rec["id"], status=LEASE_LOST, finished=self.now(),
                    updated=self.now(),
                    lost_reason="restart_while_starting",
                    error="admin 重启时租约仍在 starting，无法确认远端状态")
            elif status == LEASE_ACTIVE:
                self._recover(rec)

    def _recover(self, rec: dict[str, Any], *,
                 lost_reason: str | None = None) -> None:
        lease_id = rec["id"]
        token = ""
        keepalive = None
        endpoint = ""
        proxy_url = ""
        proxy_token = ""
        kernel_id = ""
        fresh_endpoint = False
        old_keepalive = None
        try:
            latest = self.store.find_lease(lease_id)
            if latest is None or latest.get("status") != LEASE_ACTIVE:
                return
            cancel = self._cancel_event(lease_id)
            if cancel is not None and cancel.is_set():
                return
            token = self.token_for(rec.get("account") or "")
            assignment = self.allocate(token, self.cfg.accelerator,
                                       notebook_hash=self._nbh(rec.get("account") or ""))
            endpoint = assignment.get("endpoint") or ""
            if not endpoint or (rec.get("endpoint") and endpoint != rec.get("endpoint")):
                # allocate 新建了另一个 runtime；它不该被留下占槽位。
                fresh_endpoint = bool(endpoint and rec.get("endpoint"))
                raise RuntimeError("runtime 已被回收或更换（endpoint 不一致）")
            keepalive = self._start_keepalive(token, endpoint, rec.get("account") or "")
            proxy_url = assignment.get("proxy_url") or ""
            proxy_token = assignment.get("proxy_token") or ""
            kernel_id = self.create_session(proxy_url, proxy_token)
            stdout, stderr, rc = self.execute_code(
                proxy_url, proxy_token, kernel_id, build_probe_script(self.cfg),
                timeout=PROBE_TIMEOUT_S, access_token=token, endpoint=endpoint)
            alive = False
            if rc == 0:
                raw = _marker(stdout or "", "__BRIDGE_PROBE__") or "{}"
                try:
                    alive = bool(json.loads(raw).get("alive"))
                except (json.JSONDecodeError, AttributeError):
                    alive = False
            if not alive:
                raise RuntimeError("远端 bridge serve 不在了")
            with self._lock:
                old = self._live.get(lease_id) or {}
                old_keepalive = old.get("keepalive")
                self._live[lease_id] = {
                    "token": token, "endpoint": endpoint,
                    "proxy_url": proxy_url, "proxy_token": proxy_token,
                    "kernel_id": kernel_id, "keepalive": keepalive,
                }
            # 旧 keepalive 不能继续给旧 runtime 续命（probe 恢复会走到这里）。
            if old_keepalive is not None and old_keepalive is not keepalive:
                try:
                    old_keepalive.set()
                except Exception:  # noqa: BLE001
                    pass
            updated = self._update_if(
                lease_id, LEASE_ACTIVE, status=LEASE_ACTIVE, endpoint=endpoint,
                updated=self.now(), last_probe_at=self.now(),
                probe_failures=0, degraded=False, recovered=True, error=None,
                lost_reason=None)
            if updated is None:
                # stop 在恢复过程中接管了；别把新 serve 留在线上。
                with self._lock:
                    self._live.pop(lease_id, None)
                self._kill_remote(proxy_url, proxy_token, kernel_id, token, endpoint)
                try:
                    keepalive.set()
                except Exception:  # noqa: BLE001
                    pass
        except Exception as exc:  # noqa: BLE001
            if keepalive is not None:
                try:
                    keepalive.set()
                except Exception:  # noqa: BLE001
                    pass
            # 恢复失败 = 租约即将 lost：旧 keepalive 必须停掉，_live 不能继续
            # 指向一个已经不可达的 runtime。
            with self._lock:
                old = self._live.pop(lease_id, {})
            old_keepalive = old.get("keepalive")
            if old_keepalive is not None and old_keepalive is not keepalive:
                try:
                    old_keepalive.set()
                except Exception:  # noqa: BLE001
                    pass
            if fresh_endpoint and token and endpoint:
                try:
                    self.unassign(token, endpoint)
                except Exception:  # noqa: BLE001
                    pass
            self._update_if(
                lease_id, LEASE_ACTIVE, status=LEASE_LOST, finished=self.now(),
                updated=self.now(),
                lost_reason=lost_reason or _lost_reason_from(exc),
                error=_redact(f"恢复失败：{type(exc).__name__}: {exc}", token))

    def _monitor_loop(self) -> None:
        while not self._stop.wait(max(1.0, float(self.cfg.monitor_interval_s))):
            now = self.now()
            try:
                leases = self.store.leases()
            except Exception:  # noqa: BLE001 — 状态库暂时读不了不能让监控线程死掉
                continue
            for rec in leases:
                if rec.get("status") != LEASE_ACTIVE:
                    continue
                expires = rec.get("expires_at")
                if expires and now >= expires:
                    try:
                        self.stop(rec["id"], reason="ttl")
                    except Exception:  # noqa: BLE001 — 单个租约失败不影响其它
                        pass
                    continue
                try:
                    rotating = self.maybe_rotate(rec, now)
                except Exception:  # noqa: BLE001 — 轮换失败不能拖垮监控
                    rotating = False
                if rotating:
                    continue
                try:
                    self._probe_active(rec, now)
                except Exception:  # noqa: BLE001 — 探活失败不能拖垮监控
                    pass

    def maybe_rotate(self, rec: dict[str, Any], now: float) -> bool:
        """到期前主动轮换。返回 True 表示已触发停旧建新，本轮跳过探活。

        单 runtime 槽位（免费档）下无法双租约并行，采用“标记 + 到期前切
        换”：剩余 < rotate_before_s 时标记 rotation=scheduled（bridge 本
        来就在 <900s 停接新会话、<600s 排空）；剩余 <= rotate_grace_s 时
        停旧建新——stop 不 unassign，bootstrap 用稳定 notebook hash 大概率
        复用同一 runtime，新会话暂停约一个 bootstrap 的时间（热缓存通常
        1 分钟内）。新租约记录 rotated_from/endpoint，方便回滚。
        轮换失败不致命：admin 的 ensure 线程（5 分钟一轮）会在旧租约终态
        后补建；rotation=failed 时不再重复触发。
        """
        lease_id = rec["id"]
        expires = rec.get("expires_at")
        if not expires:
            return False
        remaining = float(expires) - now
        before = float(getattr(self.cfg, "rotate_before_s", ROTATE_BEFORE_S)
                       or ROTATE_BEFORE_S)
        grace = float(getattr(self.cfg, "rotate_grace_s", ROTATE_GRACE_S)
                      or ROTATE_GRACE_S)
        if remaining > before:
            return False
        rotation = rec.get("rotation")
        if rotation in ("in_progress", "done", "failed"):
            return rotation == "in_progress"
        if remaining > grace:
            if rotation != "scheduled":
                self._update_if(lease_id, LEASE_ACTIVE, rotation="scheduled",
                                updated=self.now())
                logger.info("lease_rotate_scheduled lease_id=%s remaining_s=%.0f",
                            lease_id, remaining)
            return False
        updated = self._update_if(lease_id, LEASE_ACTIVE, rotation="in_progress",
                                  updated=self.now())
        if updated is None:
            return False  # stop 已接管
        logger.info("lease_rotate_start lease_id=%s remaining_s=%.0f",
                    lease_id, remaining)
        self._spawn(self._rotate_worker, lease_id, rec.get("account") or "",
                    rec.get("endpoint") or "")
        return True

    def _rotate_worker(self, old_id: str, account: str, old_endpoint: str) -> None:
        """轮换后台线程：停旧租约（同步），再建新租约（异步 bootstrap）。"""
        try:
            try:
                self.stop(old_id, reason="rotate", async_=False)
            except Exception:
                # 旧租约可能已被 stop/TTL 接管；只要它已终态就继续建新。
                cur = self.store.find_lease(old_id)
                if cur is not None and cur.get("status") not in TERMINAL_STATUSES:
                    raise
            try:
                new_rec = self.create(account, async_=True)
            except LeaseConflict:
                # 并发 ensure/create 已建了新的；复用它。
                existing = self._holding_for(account)
                if existing is None:
                    raise
                new_rec = existing
            self._update(new_rec["id"], rotated_from=old_id,
                         rotated_from_endpoint=old_endpoint or None)
            try:
                self._update(old_id, rotation="done", updated=self.now())
            except Exception:  # noqa: BLE001 — 旧租约已终态，标记失败不影响轮换
                pass
            logger.info("lease_rotated old_id=%s new_id=%s endpoint=%s",
                        old_id, new_rec["id"], old_endpoint or "")
        except Exception as exc:  # noqa: BLE001 — 轮换失败不致命，ensure 线程会补建
            logger.warning("lease_rotate_failed old_id=%s error=%s",
                           old_id, type(exc).__name__)
            try:
                self._update(old_id, rotation="failed", updated=self.now())
            except Exception:  # noqa: BLE001
                pass
        finally:
            self._forget(threading.current_thread())

    def _probe_once(self, proxy_url: str, proxy_token: str, kernel_id: str,
                    token: str, endpoint: str) -> tuple[bool, str, bool]:
        """执行一次探活。返回 (alive, err, runtime_alive)。

        runtime_alive 表示 kernel 通路本身是通的（execute_code 正常返回）：
        此时 serve 死了可以原地重启；反之 kernel 都不通，runtime 很可能已死。
        """
        if not kernel_id:
            return False, "no kernel", False
        try:
            stdout, stderr, rc = self.execute_code(
                proxy_url, proxy_token, kernel_id, build_probe_script(self.cfg),
                timeout=PROBE_TIMEOUT_S, access_token=token, endpoint=endpoint)
        except Exception as exc:  # noqa: BLE001
            return False, _redact(f"{type(exc).__name__}: {exc}",
                                  token, self.relay_token), False
        if rc == 0:
            raw = _marker(stdout or "", "__BRIDGE_PROBE__") or "{}"
            try:
                alive = bool(json.loads(raw).get("alive"))
            except (json.JSONDecodeError, AttributeError):
                alive = False
            return alive, "" if alive else "bridge serve 不在了", True
        err = _redact((stderr or stdout or "")[-160:], token, self.relay_token)
        return False, f"probe rc={rc} {err}", True

    def _restart_serve(self, lease_id: str, rec: dict[str, Any],
                       live: dict[str, Any], token: str) -> bool:
        """runtime 活着但 serve 死了：原地重跑 bootstrap（kill_old + start_bridge）。

        返回 True 表示重启后探活通过。任何异常/超时都返回 False，调用方继续
        走失败计数（不会因此丢租约）。阻塞 monitor 线程最多 300 秒；热
        runtime 上 artifacts/pi 都有缓存，通常 1 分钟内完成。
        """
        try:
            code = build_bootstrap(self.cfg, self.relay_token, lease_id=lease_id,
                                   expires_at=rec.get("expires_at"))
            stdout, stderr, rc = self.execute_code(
                live.get("proxy_url") or "", live.get("proxy_token") or "",
                live.get("kernel_id") or "", code,
                timeout=min(int(self.cfg.bootstrap_timeout_s or BOOTSTRAP_TIMEOUT_S), 300),
                access_token=token,
                endpoint=live.get("endpoint") or rec.get("endpoint") or "")
            if rc != 0 or _marker(stdout or "", "__BRIDGE_BOOTSTRAP__") != "ok":
                return False
            alive, _err, _runtime_alive = self._probe_once(
                live.get("proxy_url") or "", live.get("proxy_token") or "",
                live.get("kernel_id") or "", token,
                live.get("endpoint") or rec.get("endpoint") or "")
            return alive
        except Exception:  # noqa: BLE001 — 重启失败只影响本次探活，不改租约状态
            return False

    def _probe_active(self, rec: dict[str, Any], now: float) -> None:
        """周期探活：lease 说 active，但远端 serve 可能已经消失。

        只靠 TTL 会让 admin 在最长 6 小时内继续发布 active，bridge 调度器
        会把它当成可接活的执行端。这里每 PROBE_INTERVAL_S 探一次。
        失败计数达到 probe_degraded_at 时先标记 degraded（bridge 停接新会
        话、已有会话可接续），并在 runtime 还活着时原地重启一次 serve；
        达到 probe_fail_limit 才走完整恢复（重新 allocate + 新 kernel +
        probe），仍然探不到才标记 lost。探活本身不杀远端、不 unassign。
        """
        lease_id = rec["id"]
        interval = float(getattr(self.cfg, "probe_interval_s", PROBE_INTERVAL_S)
                         or PROBE_INTERVAL_S)
        degraded_at = int(getattr(self.cfg, "probe_degraded_at", PROBE_DEGRADED_AT)
                          or PROBE_DEGRADED_AT)
        fail_limit = int(getattr(self.cfg, "probe_fail_limit", PROBE_FAIL_LIMIT)
                         or PROBE_FAIL_LIMIT)
        last = float(rec.get("last_probe_at") or 0)
        if now - last < interval:
            return
        with self._lock:
            if lease_id in self._probing:
                return
            live = dict(self._live.get(lease_id) or {})
            if not live:
                return
            self._probing.add(lease_id)
        token = ""
        try:
            account = rec.get("account") or ""
            token = live.get("token") or (self.token_for(account) if account else "")
            endpoint = live.get("endpoint") or rec.get("endpoint") or ""
            proxy_url = live.get("proxy_url") or ""
            proxy_token = live.get("proxy_token") or ""
            kernel_id = live.get("kernel_id") or ""
            alive, err, runtime_alive = self._probe_once(
                proxy_url, proxy_token, kernel_id, token, endpoint)
            if alive:
                self._update_if(lease_id, LEASE_ACTIVE,
                                last_probe_at=self.now(), updated=self.now(),
                                probe_failures=0, degraded=False, error=None)
                return
            failures = int(rec.get("probe_failures") or 0) + 1
            degraded = failures >= degraded_at
            updated = self._update_if(
                lease_id, LEASE_ACTIVE,
                last_probe_at=self.now(), updated=self.now(),
                probe_failures=failures,
                degraded=degraded,
                error="探活失败：" + (err or "bridge serve 不在了"))
            if updated is None:
                return  # stop 已接管，别再触发恢复
            if degraded and failures == degraded_at and runtime_alive and kernel_id:
                # runtime 还活着，只是 serve 死了：原地重启一次 serve；成功
                # 则清零失败计数、取消 degraded，不必走完整恢复。每个失败
                # 周期只试一次（failures==degraded_at 时），避免反复重跑。
                if self._restart_serve(lease_id, rec, live, token):
                    self._update_if(lease_id, LEASE_ACTIVE,
                                    last_probe_at=self.now(), updated=self.now(),
                                    probe_failures=0, degraded=False, error=None)
                    return
            if failures >= fail_limit:
                # kernel 可能已经死了：完整恢复一次。_recover 会重新探活，
                # 仍然失败才把 lease 标记 lost（并发布给 bridge 调度器）。
                self._recover(rec, lost_reason="probe_failed_4x")
        finally:
            with self._lock:
                self._probing.discard(lease_id)
