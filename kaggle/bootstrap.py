#!/usr/bin/env python3
"""Kaggle 执行端 bootstrap（P0 探针；单文件、仅标准库）。

复用 Colab 的 bootstrap 逻辑（``harness/colab_templates.py::_BOOTSTRAP_TEMPLATE``），
差异按实施方案 §3.2：

1. ``/work`` 不可写 → ``/kaggle/working/work``，并把 ``/work`` 软链过去；
   roots 保持 ``/work`` 不变（控制面 path_map 依赖它）。
2. Kaggle 镜像没有 ``/tools/node/bin`` 且通常不带 node → 下载官方 tarball 到
   ``/usr/local/lib/node-v<ver>``，再 symlink 到 ``/usr/local/bin``。
3. 给 ``bridge serve`` 注入 ``BRIDGE_RUNTIME_KIND=kaggle`` 与
   ``BRIDGE_LEASE_EXPIRES_AT=start+12h``（可用 ``BRIDGE_LEASE_TTL_S`` 覆盖）。
4. ``bridge serve`` 退出即脚本退出（不重拉、不吞错），每 60s 打印一行心跳，
   便于验证 batch 不被“20 分钟交互 idle”规则误杀。

nonce 配置来源（按优先级）
--------------------------
1. **environment**：``BRIDGE_CLAIM_URL`` 与 ``BRIDGE_CLAIM_NONCE`` 必须成对提供。
2. **Kaggle secrets**：通过 ``UserSecretsClient`` 读取同名 secret；backend 可选，默认 ``kaggle``。
3. **私有 dataset**：扫描 ``/kaggle/input/<dataset-slug>/bridge-claim.json``，要求文档
   包含 ``claim_url``、``claim_backend``、``lease_id``、``nonce`` 四个必需字段，
   并可选携带 ``register_name``（控制面逐槽位注册名）；必需字段必须为非空字符串，
   可选字段存在时必须为非空字符串，未知多余字段仍拒绝。

这是三源 claim 契约：nonce 只能单次使用，并受 TTL 约束。claim 成功后 relay token
只经 claim 响应处理进入 ``serve`` 子进程环境，永不写入 dataset 或 kernel 代码；不打印、
不落盘、不进入 argv。不存在独立 relay-token 读取旁路。

约定输出的证据行（控制面解析用）::

    __KAGGLE_BOOTSTRAP__ ok
    __KAGGLE_TOKEN__ source=dataset:... len=64
    __KAGGLE_REGISTER__ name=kaggle name_source=claim lease_source=claim
    __BRIDGE_PID__ 1234
    __BRIDGE_NODE__ 22.23.4
    __BRIDGE_GO__ installed:1.27.5
    __BRIDGE_PI__ 1.8.0
    __BRIDGE_STATE__ downloaded
    __BRIDGE_ARTIFACTS__ {...}
    __BRIDGE_LEASE__ {"kind":"kaggle","id":"...","expires_at":...}
    __KAGGLE_GITCRED__ {"degraded":false,"dst":"...","ls_remote_rc":0,"state":"staged",...}
    __BRIDGE_GITCRED__ {"degraded":false,...}
    __KAGGLE_GITCRED_DEGRADED__ reason=staging_missing
    heartbeat ts=... uptime_s=60 pid=1234 rss_mb=42 state=running

用法：把这个文件作为 script kernel 的 ``script.py`` 直接运行。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

# —— 可覆盖配置（env 优先，均非秘密）——
BRIDGE_BIN = os.environ.get("BRIDGE_BIN", "/usr/local/bin/bridge")
BRIDGE_URL = os.environ.get("BRIDGE_URL", "")
BRIDGE_SHA256 = os.environ.get("BRIDGE_SHA256", "").lower()
RELAY_URL = os.environ.get(
    "BRIDGE_RELAY_URL", "wss://code.stickland.top/v1/tunnel/register-kaggle"
)
NAME = os.environ.get("BRIDGE_NAME", "kaggle")
#: serve 注册名解析：explicit env > claim 显式 register_name > claim lease_id
#: 派生 > claim meta backend（显式映射，仅 env/secrets 通道）> 现默认。
#: 默认派生规则与 harness/kaggle_lease.py:register_name_from_lease_id 逐字镜像
#: （本文件单文件独立运行，不能 import harness）：一等池 claim lease_id 形如
#: <owner>/bridge-kaggle-<slug>-<slot+1>-<stamp>，默认统一派生裸 kaggle
#: （执行端只认 kaggle 的单后端部署）；控制面开启多槽位注册名后，claim 会带
#: 显式 register_name（kaggle-balsercamps[-N]），bootstrap 直接采用，使
#: 19018/19020-19023 各槽位端口都有对应隧道。探针形态（slug/id 含独立 probe
#: 段，或已是 kaggle-<name> 裸名）仍保留原名，同 lease 重启同名、重启不换名。
DEFAULT_REGISTER_NAME = "kaggle"
CLAIM_BACKEND_TO_REGISTER_NAME = {"kaggle": "kaggle"}
_KERNEL_SLUG_RE = re.compile(r"^bridge-kaggle-([a-z0-9][a-z0-9_-]*)-(\d+)-(\d{8}T\d{6})$")
#: 一等池新 kernel 必须注册为裸 kaggle（执行端 19020 只认此名）；
#: 探针租约（slug/id 含独立 probe 段，或已是 kaggle-<name> 裸名）保留原名。
_FIRST_CLASS_REGISTER_NAME = "kaggle"
_PROBE_TOKEN_RE = re.compile(r"(?:^|[-_/])probe(?:[-_/]|$)", re.I)


def register_name_from_lease_id(lease_id: str) -> str:
    """由 claim lease_id 确定性派生 serve 注册名（无随机、重启同名）。

    一等池生产形态 <owner>/bridge-kaggle-<slug>-<slot+1>-<stamp> 统一返回
    裸 kaggle，供执行端 19020 接收；探针形态（slug 或 id 含独立 ``probe``
    段）仍还原为 kaggle-<slug>[-<slot+1>]，已是 ``kaggle-<name>`` 的裸名
    原样透传。其余非生产 id 走净化兜底（小写、非字母数字折为 -）。
    与 harness/kaggle_lease.py 同名函数逐字镜像。
    """
    raw = str(lease_id or "").strip()
    slug_part = raw.rsplit("/", 1)[-1]
    m = _KERNEL_SLUG_RE.match(slug_part)
    if m:
        slug, slot_no = m.group(1), int(m.group(2))
        if _PROBE_TOKEN_RE.search(slug) or _PROBE_TOKEN_RE.search(raw):
            return f"kaggle-{slug}" if slot_no <= 1 else f"kaggle-{slug}-{slot_no}"
        return _FIRST_CLASS_REGISTER_NAME
    cleaned = re.sub(r"[^a-z0-9]+", "-", raw.lower()).strip("-")
    if not cleaned:
        return ""
    if cleaned == "kaggle" or cleaned.startswith("kaggle-"):
        return cleaned
    return f"kaggle-{cleaned}"
ROOTS = os.environ.get("BRIDGE_ROOTS", "/work,/tmp,/kaggle/working")
MAX_JOBS = int(os.environ.get("BRIDGE_MAX_JOBS", "2"))
MAX_SESSIONS = int(os.environ.get("BRIDGE_MAX_SESSIONS", "2"))
SESSION_MEM_MB = int(os.environ.get("BRIDGE_SESSION_MEM_MB", "0"))
SESSION_IDLE = os.environ.get("BRIDGE_SESSION_IDLE", "45m")
TIMEOUT = os.environ.get("BRIDGE_TIMEOUT", "1h")
DETACH_GRACE = os.environ.get("BRIDGE_SESSION_DETACH_GRACE", "90s")
SUSPEND_TTL = os.environ.get("BRIDGE_SESSION_SUSPEND_TTL", "2h")
LOG = os.environ.get("BRIDGE_LOG", "/tmp/bridge-serve.log")
PIDFILE = os.environ.get("BRIDGE_PIDFILE", "/tmp/bridge-kaggle.pid")
PI_PACKAGE = os.environ.get("BRIDGE_PI_PACKAGE", "@earendil-works/pi-coding-agent@1.8.0")
PI_ENABLED = os.environ.get("BRIDGE_PI", "1") not in ("0", "false", "off", "no")
LEASE_TTL_S = int(float(os.environ.get("BRIDGE_LEASE_TTL_S", str(12 * 3600))))
NODE_VERSION = os.environ.get("BRIDGE_NODE_VERSION", "22.23.4")
NODE_SHA256 = os.environ.get("BRIDGE_NODE_SHA256", "").lower()
#: Go 工具链 pin（EXECUTOR-GO-TOOLCHAIN-0118 补齐 kaggle 面）：与
#: harness/provider_bootstrap.DEFAULT_GO_VERSION 单点同值（bridge go.mod
#: 要求 go 1.27 线），本文件单文件独立运行不能 import harness，故 env
#: 可覆盖 + 默认值同值镜像，由 tests/test_executor_go_toolchain_20261216.py
#: 钉死防漂移。GO_PREFIX 供测试/本地模拟把安装根指向隔离前缀（默认
#: /usr/local/lib 与 colab/kernel 路径同口径）。
GO_VERSION = os.environ.get("BRIDGE_GO_VERSION", "1.27.5")
GO_SHA256_AMD64 = os.environ.get(
    "BRIDGE_GO_SHA256_AMD64",
    "174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91",
).lower()
GO_SHA256_ARM64 = os.environ.get(
    "BRIDGE_GO_SHA256_ARM64",
    "6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb",
).lower()
GO_ENABLED = os.environ.get("BRIDGE_GO", "1") not in ("0", "false", "off", "no")
GO_PREFIX = os.environ.get("BRIDGE_GO_PREFIX", "/usr/local/lib")
#: go/gofmt 软链目录（默认 /usr/local/bin 与 colab/kernel 同口径；测试/本地
#: 模拟可用 BRIDGE_GO_LINK_DIR 指向隔离目录，避免覆写系统 go）。
GO_LINK_DIR = os.environ.get("BRIDGE_GO_LINK_DIR", "/usr/local/bin")
NODE_MIN = (22, 19)
HEARTBEAT_S = int(float(os.environ.get("BRIDGE_HEARTBEAT_S", "60")))

#: nonce 领取：环境变量、Kaggle secrets、私有 dataset，按此顺序尝试。
CLAIM_URL = os.environ.get("BRIDGE_CLAIM_URL", "")
CLAIM_NONCE = os.environ.get("BRIDGE_CLAIM_NONCE", "")
CLAIM_BACKEND = os.environ.get("BRIDGE_CLAIM_BACKEND", "kaggle")
#: 用递归 glob 同时覆盖 /kaggle/input/<slug>/bridge-claim.json 与平台可能出现的
#: /kaggle/input/<slug>/<version>/bridge-claim.json（2026-12-07 挂载布局疑点加固）。
CLAIM_DATASET_GLOB = os.environ.get(
    "BRIDGE_CLAIM_DATASET_GLOB", "/kaggle/input/**/bridge-claim.json"
)
#: 挂载面证据根路径；只列路径，不读取任何文件。
KAGGLE_INPUT_ROOT = "/kaggle/input"


def _env_float(names, default: float) -> float:
    for name in names:
        raw = os.environ.get(name, "")
        if raw:
            try:
                return float(raw)
            except (TypeError, ValueError):
                return float(default)
    return float(default)


#: dataset 通道等待上限/间隔（秒）：秒准入 kernel 可能在 dataset 挂载就绪前
#: 启动，claim 文件会稍后出现；env/secrets 通道不重试（见 acquire_relay）。
#: 2026-12-07 挂载竞态修复：600s 实证不足以覆盖 Kaggle 挂载滞后（排队 18601s 后
#: 准入仍 600s 未见 claim 文件），上限提高到 1800s；poll 15s 不变。
CLAIM_DATASET_RETRY_TIMEOUT_S = _env_float(
    ("BRIDGE_CLAIM_DATASET_RETRY_TIMEOUT_S", "BRIDGE_CLAIM_DATASET_WAIT_TIMEOUT_S"), 1800.0
)
CLAIM_DATASET_RETRY_POLL_S = _env_float(
    ("BRIDGE_CLAIM_DATASET_RETRY_POLL_S", "BRIDGE_CLAIM_DATASET_WAIT_POLL_S"), 15.0
)
CLAIM_DATASET_WAIT_TIMEOUT_S = CLAIM_DATASET_RETRY_TIMEOUT_S
CLAIM_DATASET_WAIT_POLL_S = CLAIM_DATASET_RETRY_POLL_S
#: 领取返回的绝对到期时间（unix 秒）；0 表示用本地 start+LEASE_TTL_S。
CLAIM_LEASE_EXPIRES_AT = 0
#: dataset claim 的租约 ID 原文；只由 claim 通道注入，env/secrets 无此字段。
CLAIM_LEASE_ID = ""
#: 证据来源标签：lease_source=claim|env|fallback；name_source=env|claim|fallback。
CLAIM_LEASE_SOURCE = "fallback"
CLAIM_NAME_SOURCE = "fallback"

#: bridge serve 瞬时退出重试：Kaggle 队列最长可达 8h，kernel 因 relay 策略刚好
#: 未热加载而秒退时，直接判死会白白烧掉一次 starts 配额并重新排队。这里在
#: in-process 退避重试几次（只对“启动后立即退出”生效，正常运行后退出仍走
#: 既有接班路径，不掩盖真故障）。
SERVE_RETRY_ATTEMPTS = max(1, int(_env_float(("BRIDGE_SERVE_RETRY_ATTEMPTS",), 3)))
SERVE_RETRY_BASE_S = max(0.0, _env_float(("BRIDGE_SERVE_RETRY_BASE_S",), 5.0))
SERVE_RETRY_MAX_S = max(SERVE_RETRY_BASE_S, _env_float(("BRIDGE_SERVE_RETRY_MAX_S",), 60.0))
#: serve 立即退出判定窗口（秒）；与 start_bridge 既有的 2s 探测保持一致。
SERVE_START_PROBE_S = max(0.0, _env_float(("BRIDGE_SERVE_START_PROBE_S",), 2.0))
#: 心跳时回显 serve 日志里与拨入/拒绝/隧道关闭相关的行，供控制面按 kernel
#: 日志定位“kernel 活着但 executor 没挂上 relay”的原因。
SERVE_EVIDENCE_MAX_LINES = max(1, int(_env_float(("BRIDGE_SERVE_EVIDENCE_MAX_LINES",), 8)))
_SERVE_EVIDENCE_RE = re.compile(
    r"REGISTER|REGISTER-REPLACED|DISCONNECT|FENCE|fence|reject|refused|空载|lease|upgrade|"
    r"error|timeout|connect|tunnel|closed|shutdown|eof|gen=|current=",
    re.I,
)
#: serve 刚启动就退出时的“永久拒绝”指纹：这类拒绝重试同一个名字不会有不同
#: 结果，只会把隧道名反复顶替（REGISTER-REPLACED），故记录原因后立即收工，
#: 让 kernel 日志里留下可逐 slot 归因的一行。
_PERMANENT_DIAL_REJECTIONS = (
    ("FENCE-REJECT", "fence_reject"),
    ("fence-reject", "fence_reject"),
    ("fence rejected", "fence_reject"),
    ("lease 标识与活跃租约不符", "lease_mismatch"),
    ("lease mismatch", "lease_mismatch"),
    ("register rejected", "register_rejected"),
    ("name not allowed", "name_not_allowed"),
    ("unauthorized", "unauthorized"),
    ("forbidden", "forbidden"),
    ("HTTP 401", "unauthorized"),
    ("HTTP 403", "forbidden"),
)
#: token 形长串（hex/base64/urlsafe）脱敏；路径/URL 含分隔符不会被整段命中。
_EVIDENCE_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{40,}(?![A-Za-z0-9_.-])")
_SERVE_TAIL = {"offset": 0}

DEFAULT_ARTIFACT_CACHE = "/work/.cache/bridge/artifacts"
DEFAULT_ARTIFACT_MANIFEST = "/work/.colab-lab/manifest.json"

#: pi ACP 适配器双文件（与 ``harness/artifacts-colab.json`` 的 pi-acp-pkg 条目同源）：
#: cjs 是 CJS bundle，直接作 .mjs 跑会报 "require is not defined"，故 bootstrap
#: 在 cjs 下载并 sha 校验通过后自生成 mjs wrapper（0755，适配器按可执行文件
#: 直接 execve）。本文件是 Kaggle script kernel 的单文件 ``script.py``，kernel
#: 侧无 harness 包可 import，故 ``PI_ACP_MJS_SOURCE`` 为
#: ``harness/modelscope_lease.py`` 中同名模板的逐字副本；
#: ``tests/test_kaggle_bootstrap_pi_acp_mjs.py`` 以 335B 字面量 + 魔搭模板
#: 双钉住防漂移。
PI_ACP_PKG_CJS = "/work/pi-acp-pkg.cjs"
PI_ACP_PKG_MJS = "/work/pi-acp-pkg.mjs"
PI_ACP_MJS_SOURCE = """#!/usr/bin/env node
// 由 modelscope bootstrap 生成：pi-acp-pkg 是 CJS bundle，
// 直接作 .mjs 运行会报 "require is not defined"，故用 createRequire 加载。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('@@CJS@@');

export default pkg;
"""

_START = time.time()
_STATE = {"child": None, "stopping": False}


# —— 基础工具 ——


def log(msg: str) -> None:
    print("[bootstrap %s] %s" % (time.strftime("%H:%M:%S"), msg), flush=True)


def emit(marker: str, value) -> None:
    print("%s %s" % (marker, value), flush=True)


def fail(msg: str) -> "None":
    emit("__KAGGLE_ERROR__", msg)
    raise SystemExit(1)


def sh(cmd: str, timeout: int = 600) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, shell=True, text=True, capture_output=True, timeout=timeout)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: str, timeout: int = 600) -> str:
    """下载到 dest；返回 sha256。Cloudflare 对默认 urllib UA 返回 403。"""
    req = urllib.request.Request(url, headers={"User-Agent": "bridge-executor/2.0"})
    tmp = dest + ".tmp"
    os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
    with urllib.request.urlopen(req, timeout=timeout) as resp, open(tmp, "wb") as f:
        shutil.copyfileobj(resp, f)
    got = sha256_file(tmp)
    os.replace(tmp, dest)
    return got


# —— 1) relay 配置：nonce 领取（dataset / env）——


class ClaimError(Exception):
    """领取失败。消息只含状态/异常类型，绝不含 nonce 明文或 token。"""


class ClaimConfigurationError(ClaimError):
    """没有找到完整的 claim 配置；消息只列来源和字段名。"""


def claim_config(url: str, nonce: str, backend: str, timeout: int = 20) -> dict:
    """凭一次性 nonce 领取 relay 配置；魔搭等执行端可原样复用。

    成功返回 {relay_token, tunnel, backend, lease_expires_at, bridge_url,
    bridge_sha256}；任何失败抛 ClaimError。绝不把非 200 响应体/异常正文
    拼进错误消息，避免把秘密经日志带出去。
    """
    payload = json.dumps({"nonce": nonce, "backend": backend}).encode()
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json", "User-Agent": "bridge-executor/2.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(65536)
    except urllib.error.HTTPError as exc:
        raise ClaimError("claim HTTP %s" % exc.code) from None
    except Exception as exc:  # noqa: BLE001 — 只报异常类型，不回显 url/正文
        raise ClaimError("claim 连接失败: %s" % type(exc).__name__) from None
    try:
        doc = json.loads(raw)
    except ValueError:
        raise ClaimError("claim 响应不是 JSON") from None
    if not isinstance(doc, dict):
        raise ClaimError("claim 响应格式错误")
    token = doc.get("relay_token")
    if not isinstance(token, str) or not token:
        raise ClaimError("claim 响应缺少 relay_token")

    def _s(key: str, default: str = "") -> str:
        value = doc.get(key)
        return value if isinstance(value, str) else default

    try:
        expires = int(doc.get("lease_expires_at") or 0)
    except (TypeError, ValueError):
        expires = 0
    return {
        "relay_token": token,
        "tunnel": _s("tunnel"),
        # 不凭请求 backend 伪造响应字段：缺 backend 时走注册名 fallback（emit 标明）。
        "backend": _s("backend"),
        "lease_expires_at": expires,
        "bridge_url": _s("bridge_url"),
        "bridge_sha256": _s("bridge_sha256").lower(),
    }


def register_name_from_claim(meta: dict | None, environ=None) -> tuple[str, str]:
    """解析 serve 注册名，返回 ``(name, name_source)``。

    优先级：env ``BRIDGE_NAME`` 显式设置 > env ``BRIDGE_CLAIM_REGISTER_NAME``
    > claim meta ``register_name``（控制面多槽位显式下发）> claim lease_id
    派生（dataset 通道，旧 claim 无显式名时）> claim meta backend（映射表，
    env/secrets 通道遗留兼容）> 现默认。只读公开字段，不接触 relay token。
    """
    env = os.environ if environ is None else environ
    explicit = str(env.get("BRIDGE_NAME") or "").strip()
    if explicit:
        return explicit, "env"
    explicit_claim = str(env.get("BRIDGE_CLAIM_REGISTER_NAME") or "").strip()
    if explicit_claim:
        return explicit_claim, "claim_env"
    claimed = str((meta or {}).get("register_name") or "").strip()
    if claimed:
        return claimed, "claim"
    lease_id = str((meta or {}).get("claim_lease_id") or "").strip()
    if lease_id:
        derived = register_name_from_lease_id(lease_id)
        if derived:
            return derived, "claim"
    backend = str((meta or {}).get("backend") or "").strip()
    if backend:
        return CLAIM_BACKEND_TO_REGISTER_NAME.get(backend, backend), "claim"
    return DEFAULT_REGISTER_NAME, "fallback"


def _first_class_lease_slot(lease_id: str) -> int | None:
    """生产池 lease_id → 槽位序号（1-based）；探针/非生产形态 → ``None``。"""
    raw = str(lease_id or "").strip()
    slug_part = raw.rsplit("/", 1)[-1]
    m = _KERNEL_SLUG_RE.match(slug_part)
    if not m:
        return None
    if _PROBE_TOKEN_RE.search(m.group(1)) or _PROBE_TOKEN_RE.search(raw):
        return None
    return int(m.group(2))


def _claim_evidence_keys(meta: dict | None) -> str:
    """claim 文档里与 fence/租约相关的键名（只列键名，不含值）。"""
    keys = (meta or {}).get("claim_doc_keys") or []
    return ",".join(sorted(str(k) for k in keys)) or "-"


def emit_register_evidence(meta: dict | None) -> None:
    """把“注册名 ↔ 租约名”的绑定关系写进 kernel 日志（只含公开值）。

    这是“relay agents 恒为 1 / FENCE-REJECT name=... gen=0 token= current=none”
    在 kernel 侧的可归因证据：relay 用注册名去活跃租约里找条目，注册名与
    租约声明的名字一旦分叉，就只能被 fence 拒（或在裸名下互相顶替）。
    token/nonce 值一律不出现，只对比名字与来源。
    """
    meta = meta or {}
    lease_id = str(meta.get("claim_lease_id") or "").strip() or CLAIM_LEASE_ID
    claim_name = str(meta.get("register_name") or "").strip()
    derived = register_name_from_lease_id(lease_id) if lease_id else ""
    emit("__KAGGLE_REGISTER_EVIDENCE__", (
        "name=%s name_source=%s lease_id=%s lease_source=%s claim_name=%s "
        "derived_name=%s claim_keys=%s"
    ) % (
        NAME, CLAIM_NAME_SOURCE, lease_id or "-", CLAIM_LEASE_SOURCE,
        claim_name or "-", derived or "-", _claim_evidence_keys(meta),
    ))
    if claim_name and derived and claim_name != derived:
        # 控制面显式下发的名字与 lease_id 派生名不同：多槽位部署下这是**预期**
        # （claim 名=kaggle-<slug>-N 覆盖派生裸 kaggle），但若 claim 名又退回
        # 裸 kaggle 而租约本应逐槽位，就会重现“只挂 1 个”的困境；severe=1
        # 标出后一种。只对比名字，不含任何值。
        severe = claim_name == _FIRST_CLASS_REGISTER_NAME and derived != _FIRST_CLASS_REGISTER_NAME
        emit("__KAGGLE_REGISTER_DIVERGE__", (
            "claim_name=%s derived_name=%s lease_id=%s name_source=%s severe=%d"
        ) % (claim_name, derived, lease_id or "-", CLAIM_NAME_SOURCE, 1 if severe else 0))
    slot = _first_class_lease_slot(lease_id)
    if slot is not None and NAME == _FIRST_CLASS_REGISTER_NAME:
        # 共用裸名 + 多槽位 = relay 只能挂 1 条隧道（后到顶替），其余槽位空载。
        emit("__KAGGLE_REGISTER_SHARED__", (
            "name=%s slot=%s lease_id=%s hint=relay-agents-max-1"
        ) % (NAME, slot, lease_id))


def _apply_claim(meta: dict) -> None:
    """把领取到的配置覆盖到模块级全局（隧道 / 注册名 / 租约 ID / 租约到期）。"""
    global RELAY_URL, BRIDGE_URL, BRIDGE_SHA256, CLAIM_LEASE_EXPIRES_AT
    global CLAIM_LEASE_ID, CLAIM_LEASE_SOURCE, NAME, CLAIM_NAME_SOURCE
    if meta.get("tunnel"):
        RELAY_URL = meta["tunnel"]
    if meta.get("bridge_url"):
        BRIDGE_URL = meta["bridge_url"]
    if meta.get("bridge_sha256"):
        BRIDGE_SHA256 = meta["bridge_sha256"]
    if meta.get("lease_expires_at"):
        CLAIM_LEASE_EXPIRES_AT = int(meta["lease_expires_at"])
    lease_id = str(meta.get("claim_lease_id") or "").strip()
    if lease_id:
        CLAIM_LEASE_ID = lease_id
        CLAIM_LEASE_SOURCE = "claim"
    else:
        CLAIM_LEASE_ID = ""
        CLAIM_LEASE_SOURCE = str(meta.get("lease_source") or "env").strip() or "env"
    NAME, CLAIM_NAME_SOURCE = register_name_from_claim(meta)
    emit_register_evidence(meta)


def read_claim_dataset(pattern: str | None = None) -> dict[str, str]:
    """读取私有 dataset 的完整 claim 文档，不回显文档内容。

    契约（与写入端 ``harness/kaggle_lease.py::NonceChannel.build_dataset`` 对齐）：

    * 必需四字段 ``claim_url``/``claim_backend``/``lease_id``/``nonce``，且均为
      非空（非全空白）字符串；
    * 可选第五字段 ``register_name``：存在时必须为非空字符串，原样带回返回值
      （``acquire_relay`` 用它压过 ``lease_id`` 派生名）；全空白串视为未提供
      （写入端只在非空时写该字段，语义等同缺省），非字符串视为契约漂移而拒绝；
    * 未知多余字段仍拒绝，避免契约漂移被静默接受；
    * 旧四字段文档行为不变（返回值不含 ``register_name`` 键）。
    """
    required = ("claim_url", "claim_backend", "lease_id", "nonce")
    optional = ("register_name",)
    try:
        import glob

        paths = sorted(glob.glob(pattern or CLAIM_DATASET_GLOB, recursive=True))
    except Exception:
        return {}
    for path in paths:
        try:
            with open(path, encoding="utf-8") as f:
                doc = json.load(f)
        except (OSError, ValueError, TypeError):
            continue
        if not isinstance(doc, dict):
            continue
        if set(doc) - set(required) - set(optional):
            continue
        if any(not isinstance(doc.get(key), str) or not doc[key].strip() for key in required):
            continue
        values = {key: doc[key] for key in required}
        if "register_name" in doc:
            register_name = doc["register_name"]
            if not isinstance(register_name, str):
                continue
            if register_name.strip():
                values["register_name"] = register_name
        return values
    return {}


def read_claim_secrets(
    secrets_client=None, client_factory=None
) -> dict[str, str]:
    """读取 Kaggle UserSecretsClient；client/factory 可由离线测试注入。"""
    if secrets_client is None:
        try:
            if client_factory is None:
                from kaggle_secrets import UserSecretsClient

                client_factory = UserSecretsClient
            secrets_client = client_factory()
        except Exception:
            return {}
    values = {}
    for key in ("BRIDGE_CLAIM_URL", "BRIDGE_CLAIM_NONCE", "BRIDGE_CLAIM_BACKEND"):
        try:
            value = secrets_client.get_secret(key)
        except Exception:
            continue
        if isinstance(value, str) and value.strip():
            values[key] = value.strip()
    if not values.get("BRIDGE_CLAIM_URL") or not values.get("BRIDGE_CLAIM_NONCE"):
        return {}
    return {
        "claim_url": values["BRIDGE_CLAIM_URL"],
        "nonce": values["BRIDGE_CLAIM_NONCE"],
        "claim_backend": values.get("BRIDGE_CLAIM_BACKEND", "kaggle"),
    }


def emit_claim_input_evidence(*, walk=None, glob_fn=None) -> None:
    """claim dataset 查找失败时打印 /kaggle/input 递归挂载面证据。

    只输出路径、claim glob 模式与命中数；不打开文件、不回显任何内容。
    ``walk`` / ``glob_fn`` 可注入，便于离线确定性测试。
    """
    if glob_fn is None:
        import glob as _glob

        glob_fn = _glob.glob
    walker = walk if walk is not None else os.walk

    try:
        hits = len(glob_fn(CLAIM_DATASET_GLOB, recursive=True))
    except Exception:  # noqa: BLE001 — 证据输出不得改变 fail 路径
        hits = 0

    paths: list[str] = []
    try:
        for dirpath, dirnames, filenames in walker(KAGGLE_INPUT_ROOT):
            for name in dirnames:
                paths.append(os.path.join(dirpath, name))
            for name in filenames:
                paths.append(os.path.join(dirpath, name))
    except Exception:  # noqa: BLE001 — 证据输出不得改变 fail 路径
        pass
    paths.sort()

    emit(
        "__KAGGLE_INPUT_EVIDENCE__",
        "root=%s glob=%s bridge_claim_hits=%d" % (KAGGLE_INPUT_ROOT, CLAIM_DATASET_GLOB, hits),
    )
    if not paths:
        emit("__KAGGLE_INPUT_EVIDENCE__", "%s 为空" % KAGGLE_INPUT_ROOT)
        return
    emit(
        "__KAGGLE_INPUT_EVIDENCE__",
        "%s 递归清单 count=%d" % (KAGGLE_INPUT_ROOT, len(paths)),
    )
    for path in paths:
        emit("__KAGGLE_INPUT_EVIDENCE__", "path=%s" % path)


def _claim_from_environment(environ=None) -> dict[str, str]:
    env = os.environ if environ is None else environ
    url = str(env.get("BRIDGE_CLAIM_URL") or "").strip()
    nonce = str(env.get("BRIDGE_CLAIM_NONCE") or "").strip()
    if not url or not nonce:
        return {}
    return {
        "claim_url": url,
        "nonce": nonce,
        "claim_backend": str(env.get("BRIDGE_CLAIM_BACKEND") or "kaggle").strip() or "kaggle",
    }


def _resolve_dataset_retry_value(param, env_names, module_default: float) -> float:
    if param is not None:
        try:
            return max(0.0, float(param))
        except (TypeError, ValueError):
            return max(0.0, float(module_default))
    for name in env_names:
        raw = os.environ.get(name, "")
        if raw:
            try:
                return max(0.0, float(raw))
            except (TypeError, ValueError):
                break
    try:
        return max(0.0, float(module_default))
    except (TypeError, ValueError):
        return 0.0


def wait_for_claim_dataset(reader, timeout_s=None, poll_s=None, *, sleep=None, monotonic=None):
    """重试读取 dataset claim 配置直到出现或截止；进度日志只含时长/路径/异常类型。

    默认截止 1800s、间隔 15s（``CLAIM_DATASET_RETRY_*``，可用同名 env 或参数覆盖）。
    env/secrets 通道不经此等待。读取器返回空（含瞬时解析失败）即继续等待。
    进度日志保留 attempt/elapsed/timeout/poll/pattern，便于判定挂载滞后。
    """
    timeout = _resolve_dataset_retry_value(
        timeout_s,
        ("BRIDGE_CLAIM_DATASET_RETRY_TIMEOUT_S", "BRIDGE_CLAIM_DATASET_WAIT_TIMEOUT_S"),
        CLAIM_DATASET_RETRY_TIMEOUT_S,
    )
    poll = _resolve_dataset_retry_value(
        poll_s,
        ("BRIDGE_CLAIM_DATASET_RETRY_POLL_S", "BRIDGE_CLAIM_DATASET_WAIT_POLL_S"),
        CLAIM_DATASET_RETRY_POLL_S,
    )
    mono = monotonic if monotonic is not None else time.monotonic
    sleep_fn = sleep if sleep is not None else time.sleep
    start = mono()
    polls = 0
    while True:
        polls += 1
        err_type = ""
        try:
            config = reader()
        except Exception as exc:  # noqa: BLE001 — 只报异常类型，不回显内容
            config = {}
            err_type = type(exc).__name__
        if config:
            return config
        elapsed = max(0.0, mono() - start)
        if elapsed >= timeout:
            return {}
        log(
            "claim dataset 未就绪，等待重试 elapsed_s=%.0f timeout_s=%.0f poll_s=%.0f "
            "attempt=%d pattern=%s%s"
            % (elapsed, timeout, poll, polls, CLAIM_DATASET_GLOB, (" err=" + err_type) if err_type else "")
        )
        sleep_fn(min(poll, timeout - elapsed) if poll > 0 else 0.0)


# 别名：便于按 wait 语义注入/引用。
_wait_for_claim_dataset = wait_for_claim_dataset


def acquire_relay(
    claim_url: str | None = None,
    claim_nonce: str | None = None,
    claim_backend: str | None = None,
    *,
    environ=None,
    secrets_client=None,
    secrets_factory=None,
    dataset_reader=None,
    dataset_retry_timeout_s=None,
    dataset_retry_poll_s=None,
    dataset_timeout_s=None,
    dataset_poll_s=None,
    sleep=None,
    monotonic=None,
) -> tuple[str, str, dict | None]:
    """按 env → Kaggle secrets → dataset 领取 relay 配置。

    env/secrets 各只读一次；只有 dataset 通道在 claim 文件缺失时会重试等待
    （默认 600s、间隔 15s），截止仍缺失仍抛 ``ClaimConfigurationError``。
    relay token 只有 claim 成功后才会返回给 ``main``，再由 ``start_bridge``
    注入 serve。来源读取器都可注入，便于不触网的单元测试。
    """
    explicit = {
        "claim_url": str(claim_url or "").strip(),
        "nonce": str(claim_nonce or "").strip(),
        "claim_backend": str(claim_backend or "").strip() or "kaggle",
    }
    channel = "fallback"
    if explicit["claim_url"] and explicit["nonce"]:
        config = explicit
        channel = "env"
    else:
        config = _claim_from_environment(environ)
        if config:
            channel = "env"
        if not config:
            config = read_claim_secrets(secrets_client, secrets_factory)
            if config:
                channel = "secrets"
        if not config:
            reader = dataset_reader or read_claim_dataset
            channel = "dataset"
            config = wait_for_claim_dataset(
                reader,
                timeout_s=(
                    dataset_retry_timeout_s
                    if dataset_retry_timeout_s is not None
                    else dataset_timeout_s
                ),
                poll_s=dataset_retry_poll_s if dataset_retry_poll_s is not None else dataset_poll_s,
                sleep=sleep,
                monotonic=monotonic,
            )
        if not config:
            raise ClaimConfigurationError(
                "claim 配置缺失；已尝试 environment:BRIDGE_CLAIM_URL+BRIDGE_CLAIM_NONCE, "
                "secrets:BRIDGE_CLAIM_URL+BRIDGE_CLAIM_NONCE, "
                "dataset:/kaggle/input/<dataset-slug>/bridge-claim.json"
            )
    meta = claim_config(config["claim_url"], config["nonce"], config["claim_backend"])
    # dataset claim 的 lease_id 贯穿到 _apply_claim → start_bridge；env/secrets 无该字段。
    claim_lease_id = str(config.get("lease_id") or "").strip()
    if claim_lease_id:
        meta["claim_lease_id"] = claim_lease_id
        meta["lease_source"] = "claim"
    else:
        meta["lease_source"] = "env" if channel in ("env", "secrets") else "fallback"
    # 控制面显式下发的注册名（多槽位部署）：压过 lease_id 派生，让每个槽位
    # 注册到自己的 relay 后端；旧 claim 无此字段时仍走既有派生（P1 裸 kaggle）。
    claim_register_name = str(config.get("register_name") or "").strip()
    if claim_register_name:
        meta["register_name"] = claim_register_name
    # 只把键名带回去当证据（值可能含 nonce/URL，不用于日志）。
    meta["claim_doc_keys"] = sorted(
        str(k) for k in config.keys()
        if re.search(r"fence|gen|lease|name|backend|tunnel|expires", str(k), re.I)
    )
    return meta["relay_token"], "claim", meta


# —— 2) /work 可写性 ——


def _writable(path: str) -> bool:
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, ".bridge-write-probe")
        with open(probe, "w") as f:
            f.write("ok")
        os.unlink(probe)
        return True
    except OSError:
        return False


def ensure_work_root() -> tuple[str, str]:
    """保证 ROOTS 里的 /work 存在且可写。

    Kaggle 只有 /kaggle/working；若 /work 不存在/不可写，就在
    /kaggle/working/work 建目录，再把 /work 软链过去（root 才行）。
    软链失败时退化为“把 /work 从 roots 里去掉，工作目录用 /kaggle/working”。
    """
    if _writable("/work"):
        return "native", ROOTS
    target = "/kaggle/working/work"
    try:
        os.makedirs(target, exist_ok=True)
    except OSError as exc:
        fail("无法创建 %s 也软链 /work：%s" % (target, exc))
    try:
        if not os.path.lexists("/work"):
            os.symlink(target, "/work")
    except OSError as exc:
        log("symlink /work 失败（%s），roots 改用 %s" % (exc, target))
        roots = ",".join(
            target if r.strip() == "/work" else r.strip()
            for r in ROOTS.split(",") if r.strip()
        )
        return "fallback", roots
    return "symlink", ROOTS


# —— 3) node ——


def _node_version(binpath: str) -> str:
    try:
        r = sh("%s --version" % binpath, timeout=30)
    except Exception:
        return ""
    if r.returncode != 0:
        return ""
    return (r.stdout or "").strip().lstrip("v")


def _link_node(prefix_bin: str) -> str:
    os.makedirs("/usr/local/bin", exist_ok=True)
    for tool in ("node", "npm", "npx"):
        src = os.path.join(prefix_bin, tool)
        dst = os.path.join("/usr/local/bin", tool)
        if os.path.exists(src) and not os.path.lexists(dst):
            try:
                os.symlink(src, dst)
            except OSError:
                pass
    return _node_version("/usr/local/bin/node")


def ensure_node() -> str:
    """有就用（/tools/node/bin 或 PATH），没有就下载官方 tarball。"""
    for prefix in ("/tools/node/bin", "/usr/local/bin", "/usr/bin", "/opt/node/bin"):
        if os.path.exists(os.path.join(prefix, "node")):
            ver = _link_node(prefix)
            if ver:
                return ver
    arch = "linux-x64" if sys.maxsize > 2**32 else "linux-x86"
    name = "node-v%s-%s" % (NODE_VERSION, arch)
    url = "https://nodejs.org/dist/v%s/%s.tar.gz" % (NODE_VERSION, name)
    dest = "/tmp/%s.tar.gz" % name
    try:
        got = download(url, dest, timeout=600)
    except Exception as exc:
        fail("下载 node 失败：%s: %s（url=%s）" % (type(exc).__name__, exc, url))
    if NODE_SHA256 and got != NODE_SHA256:
        fail("node sha256 不匹配：期望 %s 实际 %s" % (NODE_SHA256, got))
    extract_to = "/usr/local/lib"
    os.makedirs(extract_to, exist_ok=True)
    with tarfile.open(dest, "r:gz") as tf:
        members = [m for m in tf.getmembers() if m.name.startswith(name + "/")]
        for m in members:
            rel = m.name[len(name) + 1:]
            if not rel:
                continue
            dst = os.path.join(os.path.join(extract_to, name), rel)
            if not os.path.realpath(dst).startswith(
                os.path.realpath(os.path.join(extract_to, name)) + os.sep
            ) and os.path.realpath(dst) != os.path.realpath(os.path.join(extract_to, name)):
                raise RuntimeError("tar 成员越界: " + m.name)
        tf.extractall(extract_to, members=members)
    try:
        os.unlink(dest)
    except OSError:
        pass
    return _link_node(os.path.join(extract_to, name, "bin"))


def _go_version_of(path: str) -> str:
    try:
        r = subprocess.run([path, "version"], capture_output=True, text=True, timeout=30)
    except Exception:
        return ""
    for tok in (r.stdout or "").split():
        if tok.startswith("go") and tok[2:].replace(".", "").isdigit():
            return tok[2:]
    return ""


def ensure_go() -> str:
    """Go 工具链预装（与 colab/kernel 同口径，失败降级不拖垮租约）。

    版本命中 ``<GO_PREFIX>/go<ver>/bin/go`` 直接缓存复用不重下 68MB；
    下载走官方 go.dev/dl 并按 sha 校验，任何失败只返回 unavailable:*
    继续启动（Go 不是 bridge serve 运行依赖，绝不能按致命错误处理）。下载落
    会话隔离 mkdtemp 目录（不写固定 /tmp/<tarball> 防同机并发覆写），
    解压到安装根同父目录的 staging、校验 bin/go 版本后再 rename 进
    最终目录，中断不会留下能被版本命中误判 cached 的半成品树。装好后
    软链 /usr/local/bin/go(+gofmt) 并把 GOTOOLCHAIN=local 写入本进程
    env，start_bridge 的 env 拷贝随之继承（防租约内静默换工具链漂移）。
    """
    if not GO_ENABLED:
        return "disabled"
    want = GO_VERSION
    root = os.path.join(GO_PREFIX, "go%s" % want)
    install_bin = os.path.join(root, "bin", "go")
    for cand in (shutil.which("go"), os.path.join(GO_LINK_DIR, "go"), install_bin):
        if cand and os.path.exists(cand) and _go_version_of(cand) == want:
            if not os.path.lexists(os.path.join(GO_LINK_DIR, "go")):
                try:
                    os.makedirs(GO_LINK_DIR, exist_ok=True)
                    os.symlink(os.path.abspath(cand), os.path.join(GO_LINK_DIR, "go"))
                except OSError:
                    pass
            os.environ["GOTOOLCHAIN"] = "local"
            return "cached:" + want
    arch = {"x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(os.uname().machine, "")
    if not arch:
        return "unavailable:unsupported-arch"
    sha = GO_SHA256_AMD64 if arch == "amd64" else GO_SHA256_ARM64
    tarball = "go%s.linux-%s.tar.gz" % (want, arch)
    url = "https://go.dev/dl/" + tarball
    dl_dir = tempfile.mkdtemp(prefix="bridge-go-%s-" % want)
    staging = ""
    try:
        tmp = os.path.join(dl_dir, tarball)
        got = download(url, tmp, timeout=600)
        if sha and got != sha.lower():
            return "unavailable:sha-mismatch"
        os.makedirs(GO_PREFIX, exist_ok=True)
        staging = tempfile.mkdtemp(prefix=".go%s-staging-" % want, dir=GO_PREFIX)
        with tarfile.open(tmp, "r:gz") as tf:
            for m in tf.getmembers():
                rel = m.name.split("/", 1)[1] if "/" in m.name else ""
                if not rel:
                    continue
                dest = os.path.normpath(os.path.join(staging, rel))
                if dest != staging and not dest.startswith(staging + os.sep):
                    continue
                m.name = rel
                tf.extract(m, staging)
        if _go_version_of(os.path.join(staging, "bin", "go")) != want:
            return "unavailable:version-mismatch"
        if os.path.exists(install_bin) and _go_version_of(install_bin) == want:
            pass  # 并发 bootstrap 已装好同一版本，丢弃 staging
        else:
            if os.path.lexists(root):
                shutil.rmtree(root, ignore_errors=True)
            os.rename(staging, root)
            staging = ""
    except Exception as exc:
        return "unavailable:" + type(exc).__name__
    finally:
        if staging:
            shutil.rmtree(staging, ignore_errors=True)
        shutil.rmtree(dl_dir, ignore_errors=True)
    if _go_version_of(install_bin) != want:
        return "unavailable:version-mismatch"
    try:
        os.makedirs(GO_LINK_DIR, exist_ok=True)
        for tool in ("go", "gofmt"):
            try:
                link_tmp = os.path.join(GO_LINK_DIR, ".%s.tmp-go" % tool)
                os.symlink(os.path.join(root, "bin", tool), link_tmp)
                os.replace(link_tmp, os.path.join(GO_LINK_DIR, tool))
            except OSError:
                pass
    except OSError:
        pass
    os.environ["GOTOOLCHAIN"] = "local"
    return "installed:" + want


def ensure_roots() -> None:
    for root in str(ROOTS or "").split(","):
        root = root.strip()
        if not root:
            continue
        try:
            os.makedirs(root, exist_ok=True)
        except OSError:
            pass


# —— 3b) git 凭据 staging（与 Colab bootstrap 同一路径/同一实现）——
#
# 单文件 script kernel 不能 import harness，故这里逐字镜像
# harness/colab_templates.py::_GIT_CRED_STAGE_TEMPLATE 的 helper 与常量；
# tests/test_kaggle_gitcred_staging.py 钉住两侧行为一致。凭据值永不进
# 返回值、日志、emit 或 git 提交，只记录路径/mode/字节数/ls-remote rc。

#: 显式 git 远端（自证用），禁止从租约文件推断。
GIT_CRED_REMOTE = "https://github.com/stickland1101/colab-lab.git"
#: staging 候选根（既有安全通道落点），每个根下按标准文件名查找。
GIT_CRED_STAGE_ROOTS = ("/work/credstage", "/work/gitcred-stage")
GIT_CRED_STAGE_FILES = (".git-credentials", ".config/git/credentials", "credentials")
GIT_CRED_LSREMOTE_TIMEOUT_S = 60
#: 默认凭据路径与 helper 值（2026-12-09：匿名 HTTPS 在租约出口系统性 401）。
#: 只写路径，不写凭据值。
GIT_CRED_DEFAULT_STAGE_FILE = "/work/gitcred-stage/.git-credentials"
GIT_CRED_DEFAULT_HELPER = "store --file=/work/gitcred-stage/.git-credentials"
#: bootstrap 以 root/HOME=/root 跑，lane 会话以 root/HOME=/tmp 跑；
#: 两处 .gitconfig 都是租约上 git 实际会读的全局配置，都要覆盖。
GIT_CRED_SESSION_HOMES = ("/root", "/tmp")


def _git_cred_stage_candidates(stage_roots=None):
    roots = tuple(stage_roots) if stage_roots else GIT_CRED_STAGE_ROOTS
    for root in roots:
        for rel in GIT_CRED_STAGE_FILES:
            yield os.path.join(root, rel)


def ensure_git_default_credential(stage_file=None, homes=None, home=None):
    """staged 凭据存在时，把租约 git 全局 helper 指向它（不复制、不落空文件）。

    与 Colab staging 片段同语义：缺文件静默跳过，不创建空凭据、不改既有
    helper；返回值只含 helper 与配置路径，不含任何凭据值。
    """
    stage_file = stage_file or GIT_CRED_DEFAULT_STAGE_FILE
    if not os.path.isfile(stage_file):
        return {"helper": GIT_CRED_DEFAULT_HELPER, "configs": [], "skipped": True}
    primary = home or os.path.expanduser("~")
    selected = []
    for candidate in (primary,) + tuple(homes if homes is not None else GIT_CRED_SESSION_HOMES):
        if candidate and candidate not in selected and os.path.isdir(candidate):
            selected.append(candidate)
    written = []
    for candidate in selected:
        cfg = os.path.join(candidate, ".gitconfig")
        subprocess.run(
            ["git", "config", "--file", cfg, "credential.helper", GIT_CRED_DEFAULT_HELPER],
            check=True, capture_output=True, timeout=30,
        )
        written.append(cfg)
    return {"helper": GIT_CRED_DEFAULT_HELPER, "configs": written, "skipped": False}


def ensure_git_credentials(stage_roots=None, remote=None, home=None):
    """把 staging 区的 git 凭据装到 ~/.config/git/credentials（0600），并做 ls-remote 自证。

    与 Colab staging 片段同语义：自动 mkdir -p ~/.config/git；只从既有安全
    通道的 staging 路径复制，落位后 chmod 0600 并写 credential.helper=store；
    ls-remote 显式远端自证只记录 rc，stdout/stderr 一律不上抛；返回 dict
    仅含 src/dst/mode/bytes/ls_remote_rc/default_helper，不含任何凭据值。
    任一候选路径都找不到时抛 RuntimeError（由调用方显式降级留证）。
    """
    home = home or os.path.expanduser("~")
    dst_dir = os.path.join(home, ".config", "git")
    os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, "credentials")
    src = next((p for p in _git_cred_stage_candidates(stage_roots) if os.path.isfile(p)), None)
    if src is None:
        roots = list(stage_roots) if stage_roots else list(GIT_CRED_STAGE_ROOTS)
        raise RuntimeError(
            "gitcred staging missing: roots=%s files=%s" % (roots, list(GIT_CRED_STAGE_FILES))
        )
    shutil.copyfile(src, dst)
    os.chmod(dst, 0o600)
    subprocess.run(
        ["git", "config", "--global", "credential.helper", "store"],
        check=True, capture_output=True, timeout=30,
    )
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    r = subprocess.run(
        ["git", "ls-remote", remote or GIT_CRED_REMOTE, "HEAD"],
        capture_output=True, text=True, timeout=GIT_CRED_LSREMOTE_TIMEOUT_S, env=env,
    )
    default_helper = ensure_git_default_credential(home=home)
    return {
        "src": src,
        "dst": dst,
        "mode": oct(os.stat(dst).st_mode & 0o777),
        "bytes": os.path.getsize(dst),
        "ls_remote_rc": r.returncode,
        "default_helper": default_helper,
    }


def stage_git_credentials(stage_roots=None, remote=None, home=None):
    """执行 staging；缺失/失败不 abort，返回显式 degraded 状态供日志留证。

    Kaggle 仍要能跑只读/无凭据 lane，故无 staging 时不 fail-closed 退出，
    而是返回 ``degraded=true`` + ``reason`` 让调用方 emit 明确降级标记。
    返回值只含路径/mode/bytes/rc/错误类型，绝不含任何凭据值。
    """
    try:
        state = ensure_git_credentials(
            stage_roots=stage_roots, remote=remote, home=home
        )
    except Exception as exc:  # noqa: BLE001 — 显式降级，不静默、不阻断只读 lane
        message = str(exc)
        reason = "staging_missing" if "gitcred staging missing" in message else "staging_error"
        return {
            "state": "degraded",
            "degraded": True,
            "reason": reason,
            "error": "%s: %s" % (type(exc).__name__, message),
        }
    out = {"state": "staged", "degraded": False, "reason": ""}
    out.update(state)
    if state.get("ls_remote_rc") not in (0, None):
        out["state"] = "degraded"
        out["degraded"] = True
        out["reason"] = "ls_remote_failed"
    return out


def emit_git_cred_evidence(state: dict) -> None:
    """输出 staging 证据行；只含元数据，任何情况下都不打印凭据内容。"""
    payload = json.dumps(state, sort_keys=True)
    emit("__KAGGLE_GITCRED__", payload)
    emit("__BRIDGE_GITCRED__", payload)
    if state.get("degraded"):
        emit(
            "__KAGGLE_GITCRED_DEGRADED__",
            "reason=%s state=%s" % (state.get("reason") or "unknown", state.get("state") or "degraded"),
        )
        log(
            "git cred staging degraded: reason=%s (continuing; no-credential/read-only lanes only)"
            % (state.get("reason") or "unknown")
        )


# —— 4) bridge 二进制 ——


def ensure_bridge() -> str:
    if os.path.exists(BRIDGE_BIN) and BRIDGE_SHA256 and sha256_file(BRIDGE_BIN) == BRIDGE_SHA256:
        return "cached"
    if not BRIDGE_URL:
        if os.path.exists(BRIDGE_BIN):
            return "unverified-present"
        fail("bridge 未安装且没有配置 BRIDGE_URL")
    os.makedirs(os.path.dirname(BRIDGE_BIN) or "/usr/local/bin", exist_ok=True)
    try:
        got = download(BRIDGE_URL, BRIDGE_BIN, timeout=300)
    except Exception as exc:
        try:
            os.unlink(BRIDGE_BIN + ".tmp")
        except OSError:
            pass
        fail("下载 bridge 失败：%s: %s" % (type(exc).__name__, exc))
    if BRIDGE_SHA256 and got != BRIDGE_SHA256:
        fail("bridge sha256 不匹配：期望 %s 实际 %s" % (BRIDGE_SHA256, got))
    os.chmod(BRIDGE_BIN, 0o755)
    return "downloaded"


# —— 5) 工件（adapter/CLI，可选、单个失败不阻断；pi-acp-pkg 例外：硬失败）——


def _artifact_doc() -> dict:
    raw = os.environ.get("BRIDGE_ARTIFACTS_JSON", "")
    doc = {}
    if raw:
        try:
            if raw.lstrip().startswith("{"):
                doc = json.loads(raw)
            else:
                with open(raw) as f:
                    doc = json.load(f)
        except (OSError, ValueError) as exc:
            log("工件清单不可用：%s" % exc)
            doc = {}
    if not doc and os.environ.get("BRIDGE_ARTIFACTS_URL"):
        try:
            req = urllib.request.Request(
                os.environ["BRIDGE_ARTIFACTS_URL"],
                headers={"User-Agent": "bridge-executor/2.0"},
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                doc = json.loads(resp.read().decode())
        except Exception as exc:
            log("下载工件清单失败：%s" % exc)
            doc = {}
    if not isinstance(doc, dict):
        return {}
    return doc


def _safe_join(dest_dir: str, rel: str) -> str:
    root = os.path.realpath(dest_dir)
    dest = os.path.realpath(os.path.join(root, rel))
    if dest != root and not dest.startswith(root + os.sep):
        raise RuntimeError("tar 成员越界: " + rel)
    return dest


def _install_tar(tar_path: str, dest_dir: str, members: list) -> None:
    os.makedirs(dest_dir, mode=0o700, exist_ok=True)
    wanted = [str(m).strip().strip("/") for m in members if str(m).strip()]
    plain = {m for m in wanted if "/" not in m}
    paths = [m for m in wanted if "/" in m]
    base = os.path.basename(os.path.normpath(dest_dir))
    found_plain, found_paths = set(), set()
    with tarfile.open(tar_path, "r:gz") as tf:
        entries = tf.getmembers()
        tops = {m.name.split("/", 1)[0] for m in entries if m.name}
        strip = base + "/" if len(tops) == 1 and base in tops else ""
        for m in entries:
            if not m.isfile():
                continue
            name = m.name
            rel = name[len(strip):] if strip and name.startswith(strip) else name
            hit = None
            for p in paths:
                if name == p or name.startswith(p + "/"):
                    hit = rel
                    found_paths.add(p)
                    break
            if hit is None and os.path.basename(name) in plain:
                hit = os.path.basename(name)
                found_plain.add(hit)
            if hit is None:
                continue
            src = tf.extractfile(m)
            if src is None:
                continue
            dest = _safe_join(dest_dir, hit)
            d = os.path.dirname(dest)
            if d:
                os.makedirs(d, mode=0o700, exist_ok=True)
            tmp = dest + ".tmp"
            with open(tmp, "wb") as out:
                shutil.copyfileobj(src, out)
            os.chmod(tmp, 0o755)
            os.replace(tmp, dest)
    missing = sorted((plain - found_plain) | (set(paths) - found_paths))
    if missing:
        raise RuntimeError("tar 缺少成员: " + ",".join(missing))


def _install_file(src: str, dest: str) -> None:
    os.makedirs(os.path.dirname(dest) or ".", mode=0o700, exist_ok=True)
    tmp = dest + ".tmp"
    shutil.copyfile(src, tmp)
    os.chmod(tmp, 0o755)
    os.replace(tmp, dest)


def _pi_acp_mjs_path_for(cjs_path: str) -> str:
    if cjs_path.endswith(".cjs"):
        return cjs_path[: -len(".cjs")] + ".mjs"
    return cjs_path + ".mjs"


def _is_pi_acp_pkg_artifact(name: str, dest: str = "") -> bool:
    return (
        name == "pi-acp-pkg"
        or dest == PI_ACP_PKG_CJS
        or os.path.basename(dest) == "pi-acp-pkg.cjs"
    )


def ensure_pi_acp_mjs_wrapper(cjs_path=None, mjs_path=None) -> str:
    """由已就绪的 cjs 生成 mjs wrapper 并校正 0755；内容一致时幂等不重写。

    cjs 缺失或写盘失败抛 RuntimeError（消息含 ``pi-acp-pkg.mjs wrapper``）——
    调用方把失败转成 ``fatal-`` 状态后由 ``ensure_artifacts`` 硬失败
    （``fail()`` → 非零退出），绝不静默跳过：缺 mjs 时 bridge 会话会在
    initialize 前失败。路径缺省读模块级常量；显式 cjs 路径的 mjs 落同目录
    ``.mjs``。
    """
    cjs_path = str(cjs_path or PI_ACP_PKG_CJS)
    if not mjs_path:
        mjs_path = (
            PI_ACP_PKG_MJS
            if cjs_path == PI_ACP_PKG_CJS
            else _pi_acp_mjs_path_for(cjs_path)
        )
    mjs_path = str(mjs_path)
    if not os.path.isfile(cjs_path):
        raise RuntimeError("pi-acp-pkg.mjs wrapper: cjs 不存在: %s" % cjs_path)
    source = PI_ACP_MJS_SOURCE.replace("@@CJS@@", cjs_path)
    tmp = mjs_path + ".tmp"
    try:
        parent = os.path.dirname(os.path.abspath(mjs_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        try:
            with open(mjs_path, encoding="utf-8") as f:
                current = f.read()
        except OSError:
            current = None
        if current != source:
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(source)
            os.chmod(tmp, 0o755)
            os.replace(tmp, mjs_path)
        if stat.S_IMODE(os.stat(mjs_path).st_mode) != 0o755:
            os.chmod(mjs_path, 0o755)
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise RuntimeError(
            "pi-acp-pkg.mjs wrapper 生成失败: %s: %s" % (type(exc).__name__, exc)
        ) from exc
    return mjs_path


def _ensure_pi_acp_mjs_if_cjs_present() -> None:
    """清单无 pi-acp-pkg 条目时：默认 cjs 已在位则补齐 mjs，否则不凭空失败。

    生成失败同样硬失败（fail），与有条目路径同纪律。
    """
    if not os.path.isfile(PI_ACP_PKG_CJS):
        return
    try:
        ensure_pi_acp_mjs_wrapper()
    except Exception as exc:  # noqa: BLE001 — 统一转硬失败，消息不含秘密
        fail(
            "pi-acp-pkg mjs wrapper 硬失败: fatal-pi-acp-mjs-error: %s: %s"
            % (type(exc).__name__, str(exc)[:160])
        )


def _ensure_artifact(a: dict) -> str:
    name = str(a.get("name") or "").strip()
    if not name:
        return "skip:no-name"
    url = str(a.get("url") or "").strip()
    expected = str(a.get("sha256") or "").strip().lower()
    kind = str(a.get("kind") or "file").strip().lower()
    cache_dir = str(a.get("_cache") or DEFAULT_ARTIFACT_CACHE)
    try:
        if kind == "tar":
            dest_dir = str(a.get("dest_dir") or "")
            members = [str(x) for x in (a.get("members") or [])]
            if not dest_dir or not members:
                return "error:bad-manifest"
            cache_file = os.path.join(cache_dir, "sha256", expected) if expected else ""
            if cache_file and os.path.exists(cache_file) and sha256_file(cache_file) == expected:
                _install_tar(cache_file, dest_dir, members)
                return "cache-hit"
            data_url = url
            tmp = os.path.join("/tmp", "artifact-" + name + ".tar.gz")
            got = download(data_url, tmp)
            if expected and got != expected:
                return "sha-mismatch"
            cache_file = os.path.join(cache_dir, "sha256", got)
            os.makedirs(os.path.dirname(cache_file), mode=0o700, exist_ok=True)
            shutil.copyfile(tmp, cache_file)
            os.unlink(tmp)
            _install_tar(cache_file, dest_dir, members)
            return "downloaded"
        dest = str(a.get("dest") or "")
        is_pi_acp = _is_pi_acp_pkg_artifact(name, dest)
        if not dest:
            return "fatal-pi-acp-mjs-error:bad-manifest" if is_pi_acp else "error:bad-manifest"
        if expected and os.path.exists(dest) and sha256_file(dest) == expected:
            if is_pi_acp:
                ensure_pi_acp_mjs_wrapper(dest)
            return "cached"
        cache_file = os.path.join(cache_dir, "sha256", expected) if expected else ""
        if cache_file and os.path.exists(cache_file) and sha256_file(cache_file) == expected:
            _install_file(cache_file, dest)
            if is_pi_acp:
                ensure_pi_acp_mjs_wrapper(dest)
            return "cache-hit"
        tmp = os.path.join("/tmp", "artifact-" + name)
        got = download(url, tmp)
        if expected and got != expected:
            if is_pi_acp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                return "fatal-sha-mismatch expected=%s actual=%s" % (expected, got)
            return "sha-mismatch"
        cache_file = os.path.join(cache_dir, "sha256", got)
        os.makedirs(os.path.dirname(cache_file), mode=0o700, exist_ok=True)
        shutil.copyfile(tmp, cache_file)
        os.unlink(tmp)
        _install_file(cache_file, dest)
        if is_pi_acp:
            ensure_pi_acp_mjs_wrapper(dest)
        return "downloaded"
    except Exception as exc:
        if _is_pi_acp_pkg_artifact(name, str(a.get("dest") or "")):
            # pi-acp-pkg 硬失败纪律（与 Colab sha 守卫同口径）：wrapper 生成
            # 失败记 fatal-pi-acp-mjs-*，cjs 下载/安装失败记 fatal-pi-acp-pkg-*；
            # ensure_artifacts 写 manifest 后 fail() 非零退出，不静默放行。
            if "pi-acp-pkg.mjs wrapper" in str(exc):
                return "fatal-pi-acp-mjs-error: " + str(exc)[:160]
            return "fatal-pi-acp-pkg-error:%s: %s" % (
                type(exc).__name__, str(exc)[:120])
        state = "error:" + type(exc).__name__ + ": " + str(exc)[:120]
        return ("required-" + state) if a.get("required") else state


def ensure_artifacts() -> dict:
    doc = _artifact_doc()
    rows = doc.get("artifacts") or []
    if not rows:
        _ensure_pi_acp_mjs_if_cjs_present()
        return {"skipped": True}
    cache_dir = str(doc.get("cache_dir") or DEFAULT_ARTIFACT_CACHE)
    manifest_path = str(doc.get("manifest_path") or DEFAULT_ARTIFACT_MANIFEST)
    results = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        row = dict(row)
        row["_cache"] = cache_dir
        results[str(row.get("name"))] = _ensure_artifact(row)
    try:
        os.makedirs(os.path.dirname(manifest_path), mode=0o700, exist_ok=True)
        with open(manifest_path + ".tmp", "w") as f:
            json.dump({"version": 1, "updated": int(time.time()),
                       "artifacts": results}, f, indent=2, sort_keys=True)
        os.replace(manifest_path + ".tmp", manifest_path)
    except OSError:
        pass
    fatal = [
        "%s:%s" % (k, v) for k, v in results.items() if str(v).startswith("fatal-")
    ]
    if fatal:
        # 硬失败：manifest 已落盘留证，非零退出 → 控制面把租约标失败。
        # 只含工件名与状态/sha（fatal-sha-mismatch 带期望/实际 sha），不含秘密。
        fail("pi-acp-pkg mjs wrapper 硬失败: " + "; ".join(fatal))
    if "pi-acp-pkg" not in results:
        _ensure_pi_acp_mjs_if_cjs_present()
    bad = [k for k, v in results.items() if str(v).startswith("required-")]
    if bad:
        log("必需工件失败：%s（继续，不阻断 pi）" % ",".join(bad))
    return results


# —— 6) pi ——


def _pi_version_from_package(package: str) -> str:
    import re

    m = re.search(r"@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$", package.strip())
    return m.group(1) if m else ""


def install_pi(node_version: str) -> str:
    if not PI_ENABLED:
        return "disabled"
    if not node_version:
        return "no-node"
    try:
        major, minor = [int(x) for x in node_version.split(".")[:2]]
    except ValueError:
        return "bad-node-version"
    if (major, minor) < NODE_MIN:
        return "node-too-old:%s" % node_version
    npm = "/usr/local/bin/npm"
    if not os.path.exists(npm):
        return "no-npm"
    pi = "/usr/local/bin/pi"
    want = _pi_version_from_package(PI_PACKAGE)
    if want and os.path.exists(pi):
        r = sh("env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp %s --version" % pi,
               timeout=60)
        have = (r.stdout or r.stderr or "").strip()
        if r.returncode == 0 and have == want:
            return "cached:" + have
    r = sh("%s i -g --prefix /usr/local %s" % (npm, PI_PACKAGE), timeout=900)
    if r.returncode != 0:
        return "npm-failed:" + (r.stderr or "")[-160:].replace("\n", " ")
    agent_dir = "/tmp/.pi/agent"
    os.makedirs(agent_dir, mode=0o700, exist_ok=True)
    if not os.path.exists(pi):
        return "pi-missing"
    r = sh("env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp %s --version" % pi,
           timeout=60)
    return (r.stdout or r.stderr or "").strip()[:80] if r.returncode == 0 else "pi-exec-failed"


# —— 7) 启动 bridge serve ——


def runtime_id() -> str:
    import socket

    rid = os.environ.get("BRIDGE_RUNTIME_ID", "").strip()
    if rid:
        return rid
    try:
        host = socket.gethostname().split(".")[0][:24] or "kernel"
    except Exception:
        host = "kernel"
    return "kaggle-%s-%d" % (host, int(_START))


def _redact_evidence(text: str, limit: int = 400) -> str:
    """脱敏 serve 日志行：token 形长串替换，长度截断。不删除可定位信息。"""
    out = _EVIDENCE_TOKEN_RE.sub("<redacted>", str(text or ""))
    return out[:limit]


def _serve_log_tail(limit: int = 800) -> str:
    """serve 日志尾部原文（脱敏后）；只用于失败/证据行，不当成秘密。"""
    try:
        with open(LOG, "r", errors="replace") as f:
            return _redact_evidence(f.read()[-limit:], limit=limit)
    except OSError:
        return ""


def read_new_serve_evidence(max_lines: int | None = None) -> list[str]:
    """增量读取 serve 日志中拨入/拒绝/隧道关闭相关的行（脱敏）。

    bridge serve 自己写日志，但控制面只能看到 kernel stdout；bootstrap 如果
    不转发，出现“kernel 活着、executor 没挂上 relay”时控制面无迹可查。
    用 offset 游标只读新增部分，避免每轮心跳重复刷屏。
    """
    limit = SERVE_EVIDENCE_MAX_LINES if max_lines is None else max(1, int(max_lines))
    try:
        size = os.path.getsize(LOG)
    except OSError:
        return []
    offset = int(_SERVE_TAIL.get("offset") or 0)
    if size < offset:  # 日志被截断/轮转：从头再读
        offset = 0
    if size == offset:
        return []
    try:
        with open(LOG, "r", errors="replace") as f:
            f.seek(offset)
            data = f.read(65536)
            _SERVE_TAIL["offset"] = f.tell()
    except OSError:
        return []
    hits = [
        _redact_evidence(line.strip())
        for line in data.splitlines()
        if line.strip() and _SERVE_EVIDENCE_RE.search(line)
    ]
    return hits[-limit:]


def _permanent_dial_rejection(tail: str) -> str:
    """识别 serve 启动即退出中的永久拒绝指纹，返回原因标签（否则空串）。

    只用于“启动 2s 内就退出”的分支：此时重试同名注册只会制造隧道抖动，
    不会是暂时性网络问题；真瞬时失败仍走既有指数退避。
    """
    text = str(tail or "")
    if not text:
        return ""
    for marker, reason in _PERMANENT_DIAL_REJECTIONS:
        if marker.lower() in text.lower():
            return reason
    return ""


def start_bridge(token: str, *, attempt: int = 1) -> int | None:
    suspend_ttl = os.environ.get("BRIDGE_SESSION_SUSPEND_TTL") or SUSPEND_TTL
    args = [
        BRIDGE_BIN, "serve", "-connect", RELAY_URL, "-name", NAME,
        "-roots", ROOTS, "-max-jobs", str(MAX_JOBS),
        "-max-sessions", str(MAX_SESSIONS),
        "-session-idle", SESSION_IDLE,
        "-session-mem-mb", str(SESSION_MEM_MB),
        "-timeout", TIMEOUT, "-session-detach-grace", DETACH_GRACE,
        "-session-suspend-ttl", suspend_ttl,
        # cred install/doctor 在 serve 子进程里跑：保持 direct 形态并显式透传。
        "-env-passthrough", "BRIDGE_CRED_DIRECT_FETCH",
    ]
    expires_at = CLAIM_LEASE_EXPIRES_AT or (int(_START) + LEASE_TTL_S)
    env = os.environ.copy()
    env["BRIDGE_TOKEN"] = token
    # 子进程（kernel 里的 bridge cred install）必须继承 direct 形态；
    # serve 只透传显式列出的变量。
    env["BRIDGE_CRED_DIRECT_FETCH"] = "1"
    env["BRIDGE_RUNTIME_KIND"] = "kaggle"
    if CLAIM_LEASE_ID:
        # serve 的 -lease-id 优先读 BRIDGE_LEASE_ID；两个 ID 都写 claim 原文，
        # 避免 relay 4:1 校验时按 name 查到的 lease 文件 ID 与注册值不一致。
        env["BRIDGE_LEASE_ID"] = CLAIM_LEASE_ID
        env["BRIDGE_RUNTIME_ID"] = CLAIM_LEASE_ID
        lease_id = CLAIM_LEASE_ID
    else:
        # env/secrets 通道没有 lease_id：维持现 runtime_id() 回退。
        lease_id = runtime_id()
        env["BRIDGE_RUNTIME_ID"] = lease_id
    env["BRIDGE_LEASE_STATUS"] = "active"
    env["BRIDGE_LEASE_EXPIRES_AT"] = str(expires_at)
    env["BRIDGE_ACCELERATOR"] = "CPU"
    emit("__KAGGLE_REGISTER__", "name=%s name_source=%s lease_source=%s" % (
        NAME, CLAIM_NAME_SOURCE, CLAIM_LEASE_SOURCE,
    ))
    # 拨入尝试证据：name/relay/lease 都是公开值；token 不出现。
    emit("__KAGGLE_DIAL__", "attempt=%d name=%s relay=%s lease_id=%s runtime_id=%s" % (
        attempt, NAME, RELAY_URL, lease_id, env.get("BRIDGE_RUNTIME_ID") or "",
    ))
    os.makedirs(os.path.dirname(LOG) or "/tmp", exist_ok=True)
    try:
        _SERVE_TAIL["offset"] = os.path.getsize(LOG) if os.path.exists(LOG) else 0
    except OSError:
        _SERVE_TAIL["offset"] = 0
    _STATE["last_dial_reject"] = ""
    with open(LOG, "ab", buffering=0) as logf:
        p = subprocess.Popen(
            args, env=env, stdout=logf, stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL, start_new_session=True, close_fds=True,
        )
    _STATE["child"] = p
    with open(PIDFILE, "w") as f:
        f.write(str(p.pid))
    emit("__BRIDGE_LEASE__", json.dumps({
        "kind": "kaggle", "id": lease_id, "expires_at": expires_at,
        "ttl_s": LEASE_TTL_S,
    }, sort_keys=True))
    time.sleep(SERVE_START_PROBE_S)
    if p.poll() is not None:
        tail = _serve_log_tail()
        reject = _permanent_dial_rejection(tail)
        _STATE["last_dial_reject"] = reject
        emit("__KAGGLE_DIAL_FAIL__", "attempt=%d name=%s rc=%s reason=%s tail=%s" % (
            attempt, NAME, p.returncode, reject or "transient",
            tail.replace("\n", " | "),
        ))
        return None
    return p.pid


def start_bridge_with_retry(token: str) -> int:
    """启动 bridge serve；只对“启动后立即退出”做有界退避重试。

    正常跑起来的 serve 后续退出不走这里（heartbeat_until_exit 返回 rc，
    kernel 按现有语义退出/由控制面接班），避免把真故障吞成永久重试。
    """
    delay = SERVE_RETRY_BASE_S
    for attempt in range(1, SERVE_RETRY_ATTEMPTS + 1):
        pid = start_bridge(token, attempt=attempt)
        if pid is not None:
            return pid
        reject = str(_STATE.get("last_dial_reject") or "")
        if reject:
            # 永久拒绝：重试同一个名字只会反复顶替，立即收工并留下归因行。
            emit("__KAGGLE_DIAL_PERMANENT__", "attempt=%d name=%s lease_id=%s reason=%s" % (
                attempt, NAME, CLAIM_LEASE_ID or "", reject,
            ))
            fail(
                "bridge serve 被 relay 永久拒绝（reason=%s name=%s）；不再重试，"
                "原因见 __KAGGLE_DIAL_FAIL__ 的 serve 尾部" % (reject, NAME)
            )
        if attempt >= SERVE_RETRY_ATTEMPTS:
            break
        emit("__KAGGLE_DIAL_BACKOFF__", "attempt=%d next_in_s=%.0f/%d" % (
            attempt, delay, SERVE_RETRY_ATTEMPTS,
        ))
        if delay > 0:
            time.sleep(delay)
        delay = min(SERVE_RETRY_MAX_S, delay * 2 if delay > 0 else SERVE_RETRY_BASE_S)
    fail(
        "bridge serve 连续 %d 次启动后立即退出；详见 __KAGGLE_DIAL_FAIL__ 的 serve 尾部"
        % SERVE_RETRY_ATTEMPTS
    )
    raise AssertionError("unreachable")


def _rss_mb(pid: int) -> int:
    try:
        with open("/proc/%d/status" % pid) as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 0


def _on_term(signum, _frame):
    _STATE["stopping"] = True
    child = _STATE.get("child")
    if child and child.poll() is None:
        try:
            child.terminate()
        except OSError:
            pass


def heartbeat_until_exit(pid: int) -> int:
    """每 HEARTBEAT_S 打一行心跳；serve 一退出就返回它的退出码。

    心跳时顺带回显 serve 日志里的拨入/拒绝/隧道关闭行（__KAGGLE_SERVE__），
    让控制面只凭 kernel 日志就能定位“kernel 活着但 executor 没挂上 relay”。
    """
    child = _STATE["child"]
    next_beat = _START + HEARTBEAT_S
    while True:
        rc = child.poll()
        if rc is not None:
            # 收尾前把最后一批证据行吐出来，避免退出瞬间的拒绝原因丢失。
            for line in read_new_serve_evidence(max_lines=SERVE_EVIDENCE_MAX_LINES * 2):
                emit("__KAGGLE_SERVE__", line)
            emit("__BRIDGE_EXIT__", "rc=%s uptime_s=%d" % (rc, int(time.time() - _START)))
            return rc
        now = time.time()
        if now >= next_beat:
            emit("heartbeat", "ts=%d uptime_s=%d pid=%d rss_mb=%d state=%s" % (
                int(now), int(now - _START), pid, _rss_mb(pid),
                "stopping" if _STATE["stopping"] else "running"))
            for line in read_new_serve_evidence():
                emit("__KAGGLE_SERVE__", line)
            next_beat = now + HEARTBEAT_S
        time.sleep(1.0)


# —— chromium deps 预装（Playwright chromium install-deps 同源清单，五落点同值，见 tests/test_chromium_deps.py）——
CHROMIUM_DEPS_LIBS = (
    "libasound.so.2",
    "libatk-1.0.so.0",
    "libatk-bridge-2.0.so.0",
    "libatspi.so.0",
    "libcairo.so.2",
    "libcups.so.2",
    "libdbus-1.so.3",
    "libdrm.so.2",
    "libgbm.so.1",
    "libgio-2.0.so.0",
    "libglib-2.0.so.0",
    "libgobject-2.0.so.0",
    "libnspr4.so",
    "libnss3.so",
    "libnssutil3.so",
    "libpango-1.0.so.0",
    "libsmime3.so",
    "libssl3.so",
    "libX11.so.6",
    "libXcomposite.so.1",
    "libXdamage.so.1",
    "libXext.so.6",
    "libXfixes.so.3",
    "libXrandr.so.2",
    "libxcb.so.1",
    "libxkbcommon.so.0",
)
CHROMIUM_DEPS_PACKAGES = (
    "libasound2",
    "libatk-bridge2.0-0",
    "libatk1.0-0",
    "libatspi2.0-0",
    "libcairo2",
    "libcups2",
    "libdbus-1-3",
    "libdrm2",
    "libgbm1",
    "libglib2.0-0",
    "libnspr4",
    "libnss3",
    "libpango-1.0-0",
    "libx11-6",
    "libxcb1",
    "libxcomposite1",
    "libxdamage1",
    "libxext6",
    "libxfixes3",
    "libxkbcommon0",
    "libxrandr2",
)
CHROMIUM_DEPS_PACKAGES_T64 = (
    "libasound2t64",
    "libatk-bridge2.0-0t64",
    "libatk1.0-0t64",
    "libatspi2.0-0t64",
    "libcairo2",
    "libcups2t64",
    "libdbus-1-3",
    "libdrm2",
    "libgbm1",
    "libglib2.0-0t64",
    "libnspr4",
    "libnss3",
    "libpango-1.0-0",
    "libx11-6",
    "libxcb1",
    "libxcomposite1",
    "libxdamage1",
    "libxext6",
    "libxfixes3",
    "libxkbcommon0",
    "libxrandr2",
)

def _chromium_deps_missing_libs():
    try:
        r = subprocess.run(["ldconfig", "-p"], capture_output=True, text=True, timeout=60)
        out = (r.stdout or "") + (r.stderr or "")
    except Exception:
        out = ""
    return [lib for lib in CHROMIUM_DEPS_LIBS if lib not in out]


def _chromium_deps_fingerprint():
    joined = "".join(x + "\n" for x in CHROMIUM_DEPS_LIBS + CHROMIUM_DEPS_PACKAGES + CHROMIUM_DEPS_PACKAGES_T64)
    return hashlib.sha256(joined.encode()).hexdigest()


def _chromium_deps_write_cache():
    path = os.environ.get("BRIDGE_CHROMIUM_DEPS_CACHE", "/tmp/chromium-deps.sha256")
    try:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "w") as f:
            f.write(_chromium_deps_fingerprint() + "\n")
    except OSError:
        pass


def ensure_chromium_deps():
    # BRIDGE_CHROMIUM_DEPS=0 可关；全在则零 apt；缺失才整表 apt（先旧名、失败换 -t64），
    # 失败日志带 rc + 尾部错误，仍缺则明确 missing:<libs> 不静默。
    if os.environ.get("BRIDGE_CHROMIUM_DEPS") == "0":
        return "disabled"
    if not _chromium_deps_missing_libs():
        _chromium_deps_write_cache()
        return "cached:all-libs-present"
    for label, pkgs in (("base", CHROMIUM_DEPS_PACKAGES), ("t64", CHROMIUM_DEPS_PACKAGES_T64)):
        ok = True
        for argv in (["apt-get", "update"], ["apt-get", "install", "-y", "--no-install-recommends"] + list(pkgs)):
            try:
                r = subprocess.run(argv, capture_output=True, text=True, timeout=900)
                rc = r.returncode
                tail = ((r.stderr or "") + (r.stdout or ""))[-500:]
            except Exception as exc:
                rc = -1
                tail = "%s: %s" % (type(exc).__name__, exc)
            if rc != 0:
                print("chromium-deps apt %s failed rc=%s tail=%s" % (label, rc, tail.replace("\n", " ")), flush=True)
                ok = False
                break
        if ok:
            break
    missing = _chromium_deps_missing_libs()
    if not missing:
        _chromium_deps_write_cache()
        return "installed:all-libs-present"
    return "missing:" + ",".join(missing)


def main() -> int:
    signal.signal(signal.SIGTERM, _on_term)
    signal.signal(signal.SIGINT, _on_term)

    # 先领取/解析 relay 配置；失败即 fail-closed（错误行不含秘密）。
    try:
        token, source, claim_meta = acquire_relay()
    except ClaimConfigurationError as exc:
        # dataset 查找失败：fail 之前留下当时 /kaggle/input 的挂载面证据。
        emit_claim_input_evidence()
        fail("claim 失败：%s" % exc)
    except ClaimError as exc:
        fail("claim 失败：%s" % exc)
    if claim_meta is not None:
        _apply_claim(claim_meta)
    if not token:
        fail(
            "没有 relay 配置；已尝试 environment:BRIDGE_CLAIM_URL+BRIDGE_CLAIM_NONCE, "
            "secrets:BRIDGE_CLAIM_URL+BRIDGE_CLAIM_NONCE, "
            "dataset:/kaggle/input/<dataset-slug>/bridge-claim.json"
        )
    emit("__KAGGLE_TOKEN__", "source=%s len=%d" % (source, len(token)))

    work_mode, roots = ensure_work_root()
    globals()["ROOTS"] = roots
    emit("__KAGGLE_WORK__", work_mode + " roots=" + roots)
    ensure_roots()
    # 与 Colab bootstrap 相同 staging 路径；缺失时显式 degraded 标记并继续，
    # 保留只读/无凭据 lane 可启动，不再静默假装有 git 能力。
    gitcred_state = stage_git_credentials()
    emit_git_cred_evidence(gitcred_state)

    node_version = ensure_node()
    emit("__BRIDGE_NODE__", node_version or "none")
    emit("__BRIDGE_GO__", ensure_go())

    emit("__BRIDGE_STATE__", ensure_bridge())
    emit("__BRIDGE_ARTIFACTS__", json.dumps(ensure_artifacts(), sort_keys=True))
    emit("__BRIDGE_PI__", install_pi(node_version) or "none")
    emit("__BRIDGE_CHROMIUM_DEPS__", ensure_chromium_deps())

    # 清掉可能残留的旧 serve（同名），避免重复注册抢端口。
    try:
        with open(PIDFILE) as f:
            old = int(f.read().strip())
        os.kill(old, signal.SIGKILL)
    except Exception:
        pass
    subprocess.run(["pkill", "-f", "bridge serve .* -name " + re.escape(NAME)],
                   capture_output=True, text=True, timeout=30)
    try:
        os.unlink(PIDFILE)
    except OSError:
        pass
    time.sleep(0.5)

    pid = start_bridge_with_retry(token)
    emit("__BRIDGE_PID__", pid)
    emit("__KAGGLE_BOOTSTRAP__", "ok")
    rc = heartbeat_until_exit(pid)
    try:
        os.unlink(PIDFILE)
    except OSError:
        pass
    return rc


if __name__ == "__main__":
    sys.exit(main())
