#!/usr/bin/env python3
"""轮转配套的两个旁路能力（与决策层解耦，可离线单测）：

1. ``make_session_count_provider``：把某一租约后端（如 ``colab-c``）上的
   **真实会话数**喂给 ``RotationController._active_sessions``，让排空判断按
   “还有没有会话”而不是“代理还有几条 TCP 连接”来算。

   数据源：relay 后端的 ``/v1/health``（免签名、只读）。逐后端端口直接查询，
   报文字段 ``sessions`` / ``suspended`` / ``resumable_sessions`` 是执行端
   进程内的真实计数。选它的原因见 ``reports/iteration-rotation-drain-rescue.md``：
   代理 ``colab-proxy-status.json`` 的 ``connections`` 会把 bridge HTTP client
   的 idle keep-alive（约 90s 才消失）算进去，不能代表真实会话；``bridge
   session ps`` 只能经代理看到“当前 target”那一台，Stop 时旧 runtime 已不是
   target，拿不到它的会话。

2. ``make_pre_stop_rescue``：StopLease 之前的 best-effort 抢救。先拉旧运行时
   ``/tmp/.pi/agent/sessions`` 的 Pi 会话文件（``bridge sync pull``，不走准入），
   再拉隔离目录（``/work/<lane>``、``/tmp/lane-…`` 整棵，含 ``.git``），最后按
   活会话 CWD（``bridge session ps``，拿不到时回退到控制面仓库清单）拉
   ``/work/<dir>`` 工作区；落点 ``<dest_root>/<lease_id>/<UTC 时间戳>/``
   （下含 ``pi-sessions/``、``isolation/<root>/<dir>/``、``workspaces/<dir>/``、
   ``MANIFEST.json``）。隔离目录来源可叠加：显式路径、活会话 CWD、旧 runtime
   只读扫描、以及扫描被 draining 拒绝时从 Pi 转录反查路径。任何失败只记日志，
   绝不阻塞 Stop；只拉清单内的目录，不拉整个 runtime；有总超时上限。sync pull
   底层是流式 tar.gz，不是原子的：在途追加的 JSONL 可能截断尾行——会话发现只
   读首行 header，不受影响；恢复最多丢在途尾行。

恢复（手动流程，预热自动化是 P2 的活）：先把工作区/隔离目录推回新 runtime，再把
``pi-sessions/*.jsonl`` 推到新 runtime ``/tmp/.pi/agent/sessions/``，校验每
个 JSONL 首行能解析出 ``sessionId``，经 ``codeg_sessions.py resume`` 或 ACP
``session/load`` 续接；失败则走 P1 转录重建。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

import logging_setup

logger = logging_setup.get_logger("rotation")

PROXY_HOST = "127.0.0.1"
#: 单次 /v1/health 探测超时；排空判断是每 tick（30s）做的事，必须短。
HEALTH_TIMEOUT_S = 3.0
#: 抢救总预算 + 单个仓库预算；两者取小，整体到点即放弃。
DEFAULT_RESCUE_TIMEOUT_S = 120.0
DEFAULT_PER_REPO_TIMEOUT_S = 60.0
#: 抢救回来的落点：<state>/rescue/<lease_id>/<UTC 时间戳>/，下含 pi-sessions/、
#: workspaces/<repo>/、MANIFEST.json。旧结构（无租约 id、仓库直接挂时间戳下）
#: 是有意的破坏性变更：按旧路径读抢救结果的工具改走 summary 的 dest 字段。
RESCUE_DIRNAME = "rescue"
#: Pi 会话文件在旧 runtime 上的目录；sync pull 要求源是目录。
#: session-map.json（同目录下的单文件）明确不拉：只是 pi-acp 的内存会话表
#: 缓存，查不到它时会再遍历 JSONL 首行 header，只要 JSONL 在就能找回会话。
PI_SESSIONS_REMOTE_DIR = "/tmp/.pi/agent/sessions"
PI_SESSIONS_DIRNAME = "pi-sessions"
WORKSPACES_DIRNAME = "workspaces"
MANIFEST_FILENAME = "MANIFEST.json"
#: 单次抢救最多拉的工作区目录数；超了记 skipped（too-many-dirs）。
MAX_RESCUE_DIRS = 20
#: `bridge session ps` 的单次超时；bridge 内部另有 10 秒上下文超时。
SESSION_PS_TIMEOUT_S = 15.0

#: 隔离工作目录：除了按活会话 CWD/控制面仓库清单拉 ``/work/<repo>``，还要
#: 把 agent 自己创建的隔离目录（如 ``/work/lane-...``、``/tmp/lane-...``）
#: 整棵拉回。否则轮转时这些目录不在任何仓库/Session CWD 清单里，会随旧
#: runtime 一起消失。默认扫描 ``/work`` 与 ``/tmp``；可通过
#: ``COLAB_RESCUE_ISOLATION_ROOTS``（冒号分隔）覆盖，设为空串即关闭。
DEFAULT_ISOLATION_ROOTS = ("/work", "/tmp")
ISOLATION_DIRNAME = "isolation"
#: 单次抢救最多拉几个隔离目录；超了记 skipped（too-many-dirs）。
MAX_ISOLATION_DIRS = 8
#: 隔离目录扫描（在旧 runtime 上跑只读 python）的单次超时。
ISOLATION_SCAN_TIMEOUT_S = 15.0
#: 隔离目录扫描的“最近修改”窗口；租约 TTL 默认 6h，窗口留足一个租约。
ISOLATION_RECENT_S = 6 * 3600.0
#: 给工作区仓库保留的预算：隔离目录优先，但不能把仓库抢救全部饿死。
WORKSPACE_RESERVE_S = 30.0

_ISOLATION_SCAN_BEGIN = "__COLAB_LAB_ISOLATION_BEGIN__"
_ISOLATION_SCAN_END = "__COLAB_LAB_ISOLATION_END__"
#: 扫描/转录兜底共用的目录名规则：跳过基础设施与包缓存，只收工作目录。
_ISOLATION_SKIP_NAMES = frozenset(
    {
        ".cache",
        ".colab-lab",
        ".config",
        ".executor",
        ".local",
        ".npm",
        ".pi",
        ".venv",
        "__pycache__",
        "codexacp",
        "codex-acp",
        "dist-packages",
        "node_modules",
        "pi",
        "pi-acp",
        "pip-cache",
        "site-packages",
        "venv",
    }
)
_ISOLATION_NAME_HINTS = (
    "lane",
    "colab-",
    "okx-",
    "share-bundle",
    "betapush",
    "migration",
    "workspace",
    "repo-",
    "wip-",
)
#: 在旧 runtime 上跑的扫描器（只用标准库）。输出 JSON lines，再用起止标记
#: 包住，避免 bridge/serve 的启动日志混进解析。只读；不创建/删除远端文件。
_ISOLATION_SCAN_PY = r"""
import json, os, stat, sys

since = float(sys.argv[1])
roots = sys.argv[2:]
skip_names = {
    ".cache", ".colab-lab", ".config", ".executor", ".local", ".npm", ".pi",
    ".venv", "__pycache__", "codexacp", "codex-acp", "dist-packages",
    "node_modules", "pi", "pi-acp", "pip-cache", "site-packages", "venv",
}
skip_prefixes = (
    "hsperfdata_", "pulse-", "snap-", "systemd-private-",
)
hints = (
    "lane", "colab-", "okx-", "share-bundle", "betapush", "migration",
    "workspace", "repo-", "wip-",
)

def git_dirs(path):
    if os.path.exists(os.path.join(path, ".git")):
        return [""]
    found = []
    try:
        with os.scandir(path) as it:
            for entry in it:
                if len(found) >= 4:
                    break
                try:
                    if entry.is_dir(follow_symlinks=False) and os.path.exists(
                        os.path.join(entry.path, ".git")
                    ):
                        found.append(entry.name)
                except OSError:
                    continue
    except OSError:
        return found
    return found

print("__COLAB_LAB_ISOLATION_BEGIN__")
for root in roots:
    if not os.path.isdir(root):
        continue
    try:
        entries = sorted(os.scandir(root), key=lambda e: e.name)
    except OSError:
        continue
    for entry in entries:
        name = entry.name
        if not name or name.startswith(".") or name in skip_names:
            continue
        if any(name.startswith(prefix) for prefix in skip_prefixes):
            continue
        try:
            st = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        if not stat.S_ISDIR(st.st_mode):
            continue
        lowered = name.lower()
        hinted = any(token in lowered for token in hints)
        recent = st.st_mtime >= since
        gits = git_dirs(entry.path)
        # /work 是 agent 的根：所有非基础设施顶层目录都可能是未提交工作；
        # /tmp 噪音多，只收名字像隔离目录、或带 git 仓库且最近改过的。
        if root.rstrip("/") == "/work":
            candidate = True
        elif root.rstrip("/") == "/tmp":
            candidate = hinted or (recent and bool(gits))
        else:
            candidate = hinted or recent
        if not candidate:
            continue
        print(
            json.dumps(
                {
                    "path": entry.path,
                    "root": root.rstrip("/"),
                    "name": name,
                    "mtime": int(st.st_mtime),
                    "recent": bool(recent),
                    "hinted": bool(hinted),
                    "git": gits,
                },
                ensure_ascii=False,
            )
        )
print("__COLAB_LAB_ISOLATION_END__")
"""


# ── 后端名 → relay 端口 ────────────────────────────────────────────────────


def backend_ports(rotation_config_path: str | Path | None = None) -> dict[str, int]:
    """backend 名 → 本机 relay 端口（如 colab-c → 19004）。

    与 RotationController 同源：先取内置 ``DEFAULT_BACKENDS``，再叠加状态侧
    自动映射文件（``account-backends.json``，新增账号在这里），最后用
    ``rotation.json`` 的 accounts 覆盖。读失败时只用内置默认。
    """
    import rotation_controller as rcmod

    ports = {backend: port for backend, port in rcmod.DEFAULT_BACKENDS.values()}
    try:
        _cfg, accounts, _warnings = rcmod.load_rotation_config(
            rotation_config_path, mapping_path=rcmod.default_account_map_path()
        )
    except Exception:  # noqa: BLE001 — 配置读不了就只用内置默认
        return ports
    for ac in accounts.values():
        ports[ac.backend] = ac.port
    return ports


def _load_accounts(rotation_config_path: str | Path | None = None) -> dict[str, Any]:
    """账号映射（slug -> AccountConfig），供名字解析用。

    与 ``backend_ports`` 同源（内置 + 状态侧自动映射 + rotation.json）。
    读失败时只用内置默认。
    """
    import rotation_controller as rcmod

    try:
        _cfg, accounts, _warnings = rcmod.load_rotation_config(
            rotation_config_path, mapping_path=rcmod.default_account_map_path()
        )
    except Exception:  # noqa: BLE001 — 配置读不了就只用内置默认
        return {
            slug: rcmod.AccountConfig(backend=backend, port=port)
            for slug, (backend, port) in rcmod.DEFAULT_BACKENDS.items()
        }
    return accounts


def resolve_backend_port(
    name: str,
    account: str = "",
    *,
    ports: dict[str, int] | None = None,
    accounts: dict[str, Any] | None = None,
) -> int | None:
    """租约名/后端名 -> relay 端口。解析顺序：

    1. name 本身就是 relay 名（在 ports 里）-> 直接返回；
    2. 否则按 account 查 ``accounts[account].backend``，再查 ports；
    3. 都查不到 -> None（调用方按“未知”处理，绝不猜端口）。

    ``ports`` / ``accounts`` 为 None 时用内置默认 + rotation.json 现值
    （与 ``backend_ports`` 同源）。关键不变量：``colab`` + 空 account
    必须返回 None，不能默认 primary——租约名与账号的绑定关系只在租约行里，
    不在名字里。
    """
    if ports is None:
        ports = backend_ports()
    if accounts is None:
        accounts = _load_accounts()
    name = str(name)
    if name in ports:
        return ports[name]
    account = str(account or "")
    if account:
        cfg = accounts.get(account)
        backend = getattr(cfg, "backend", None) if cfg is not None else None
        if backend is not None and backend in ports:
            return ports[backend]
    return None


# ── 真实会话数 ──────────────────────────────────────────────────────────────


def parse_health_sessions(doc: Any) -> int | None:
    """从 bridge ``/v1/health`` 报文里取“真实会话数”。

    取 ``sessions`` / ``suspended`` / ``resumable_sessions`` 三者的最大值：
    * ``sessions``：当前占着会话槽位的数（≈ 已连接活跃会话）；
    * ``suspended``：断开但进程仍在的会话（含冻结保活）；
    * ``resumable_sessions``：执行端会话管理器里的存活会话总数。

    三者含义不同且可能部分重叠，取最大值可保证“只要还有任何活会话就 > 0”，
    从而不会在仍有会话时误判为已排空（宁可多等，不可早杀）。字段全缺时返回
    ``None``（未知），让调用方退回时间口径。
    """
    if not isinstance(doc, dict):
        return None
    values: list[int] = []
    for key in ("sessions", "suspended", "resumable_sessions"):
        raw = doc.get(key)
        if isinstance(raw, bool):
            continue
        if isinstance(raw, (int, float)):
            values.append(int(raw))
    if not values:
        return None
    return max(values)


def read_backend_session_count(
    port: int, *, host: str = PROXY_HOST, timeout_s: float = HEALTH_TIMEOUT_S
) -> int | None:
    """查询某个 relay 后端端口的 ``/v1/health``，返回真实会话数。

    任何异常（连不上、超时、非 200、坏 JSON）都返回 ``None``，绝不抛出。
    """
    url = f"http://{host}:{int(port)}/v1/health"
    try:
        with urllib.request.urlopen(url, timeout=timeout_s) as resp:  # noqa: S310 — 只连本机回环
            raw = resp.read(65536)
    except (urllib.error.URLError, OSError, ValueError):
        return None
    try:
        doc = json.loads(raw)
    except (ValueError, TypeError):
        return None
    return parse_health_sessions(doc)


def make_session_count_provider(
    *,
    host: str = PROXY_HOST,
    timeout_s: float = HEALTH_TIMEOUT_S,
    rotation_config_path: str | Path | None = None,
) -> Callable[[str, str], int | None]:
    """构造 ``session_count_provider(backend_name, account="") -> int | None``。

    端口映射与账号映射在构造时各读取一次（与控制器一致）；legacy 租约名
    （如 ``colab``）按 account 解析到 relay 端口（见 ``resolve_backend_port``）。
    失败时返回 ``None``，控制器据此退回 ``drain_timeout_s`` 时间口径。
    """
    ports = backend_ports(rotation_config_path)
    accounts = _load_accounts(rotation_config_path)

    def provider(backend: str, account: str = "") -> int | None:
        try:
            port = resolve_backend_port(backend, account, ports=ports, accounts=accounts)
            if port is None:
                return None
            return read_backend_session_count(port, host=host, timeout_s=timeout_s)
        except Exception:  # noqa: BLE001 — 提供方任何失败都不能影响排空判断
            return None

    return provider


# ── Stop 前抢救未提交工作 ──────────────────────────────────────────────────


def discover_workspace_repos(root: str | Path) -> list[str]:
    """控制面 ``root`` 下带 ``.git`` 的子目录名（≈ 工作区仓库清单）。

    控制面的 ``/home/collin`` 通过 path_map 映射到执行端 ``/work``，所以控制面
    有哪些仓库，旧运行时 ``/work`` 下大概就有同名工作区。缺失的仓库在 pull 时
    失败并被跳过，不影响其它仓库。
    """
    base = Path(root).expanduser()
    try:
        entries = list(base.iterdir())
    except OSError:
        return []
    names = []
    for entry in entries:
        try:
            if entry.is_dir() and (entry / ".git").exists():
                names.append(entry.name)
        except OSError:
            continue
    return sorted(names)


#: `bridge session ps` 行尾的 OUT/STDIN/CWD 三列（`%d/%d %d %s %s` 格式，
#: 其后是 CMD，可空）。ps 输出是 tabwriter 表格、无 JSON 模式，用行尾正则
#: 取 CWD，不依赖列对齐空格。
_PS_TAIL_RE = re.compile(r"(\d+/\d+)\s+(\d+)\s+(\S+)(?:\s+.*)?$")


def parse_session_ps_dirs(text: str, roots: Iterable[str] = ("/work",)) -> list[str]:
    """从 `bridge session ps` 的表格输出里取活会话 CWD 的顶层目录。

    只取 ``ACTIVE`` / ``SUSPENDED`` 会话的 CWD（STATE 在前三列，无空格）；
    ``/work/one-agent/sub`` → ``/work/one-agent``，``/tmp/lane-x`` →
    ``/tmp/lane-x``。去重、排序。不在给定根下的 CWD、表头、空表行、ERR 行
    一律跳过。返回值是绝对路径，调用方据此决定拉工作区还是隔离目录。
    """
    allowed = tuple(str(root).rstrip("/") for root in roots if str(root).strip())
    dirs: set[str] = set()
    for line in str(text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("BACKEND"):
            continue
        tokens = stripped.split()
        if len(tokens) < 3 or tokens[2] not in ("ACTIVE", "SUSPENDED"):
            continue
        match = _PS_TAIL_RE.search(stripped)
        if match is None:
            continue
        cwd = match.group(3)
        for root in allowed:
            prefix = root + "/"
            if cwd.startswith(prefix):
                top = cwd[len(prefix):].split("/", 1)[0]
                if top:
                    dirs.add(prefix + top)
                break
    return sorted(dirs)


def parse_session_ps_cwds(text: str) -> list[str]:
    """兼容旧调用：只返回 ``/work`` 下活会话的顶层目录名（不含 ``/work/``）。"""
    return [
        path[len("/work/"):]
        for path in parse_session_ps_dirs(text, ("/work",))
        if path.startswith("/work/")
    ]


def _session_ps_dirs(
    *,
    run: Callable[..., Any],
    bridge_bin: str,
    cfg_path: Path,
    backend: str,
    timeout_s: float,
    roots: Iterable[str] = ("/work", "/tmp"),
) -> list[str]:
    """跑 `bridge session ps` 取活会话 CWD 顶层目录；任何失败返回 []。

    用抢救已有的临时配置直连旧 relay 端口（ps 经代理只能看到当前 target
    那台）。失败/超时/空表都只意味着调用方回退到仓库清单，绝不抛出。
    """
    try:
        proc = run(
            [bridge_bin, "session", "ps", "-config", str(cfg_path), "-backend", backend],
            capture_output=True,
            timeout=timeout_s,
        )
    except Exception:  # noqa: BLE001 — ps 失败只回退，不阻塞抢救
        return []
    if int(getattr(proc, "returncode", 1)) != 0:
        return []
    raw = getattr(proc, "stdout", b"") or b""
    text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
    try:
        return parse_session_ps_dirs(text, roots)
    except Exception:  # noqa: BLE001 — 解析失败也只回退
        return []


def _session_ps_cwds(
    *,
    run: Callable[..., Any],
    bridge_bin: str,
    cfg_path: Path,
    backend: str,
    timeout_s: float,
) -> list[str]:
    """兼容旧调用：`_session_ps_dirs` 的 ``/work`` 版本，返回目录名。"""
    return [
        path[len("/work/"):]
        for path in _session_ps_dirs(
            run=run,
            bridge_bin=bridge_bin,
            cfg_path=cfg_path,
            backend=backend,
            timeout_s=timeout_s,
            roots=("/work",),
        )
        if path.startswith("/work/")
    ]


def _sync_pull(
    *,
    run: Callable[..., Any],
    bridge_bin: str,
    dest: Path,
    cfg_path: Path,
    backend: str,
    source: str,
    timeout_s: float,
) -> int:
    """一次 `bridge sync pull <dest> -from <source>`，返回退出码。"""
    cmd = [
        bridge_bin,
        "sync",
        "pull",
        str(dest),
        "-config",
        str(cfg_path),
        "-backend",
        backend,
        "-from",
        source,
    ]
    proc = run(cmd, capture_output=True, timeout=timeout_s)
    return int(getattr(proc, "returncode", 1))


def _count_tree(root: Path) -> tuple[int, int]:
    """统计目录下 regular 文件数与总字节数（拉到的 Pi 会话文件量）。"""
    files = 0
    nbytes = 0
    try:
        for path in root.rglob("*"):
            try:
                if path.is_file():
                    files += 1
                    nbytes += path.stat().st_size
            except OSError:
                continue
    except OSError:
        pass
    return files, nbytes


def _utc_stamp(ts: float) -> str:
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(ts))


def _write_backend_config(path: Path, *, backend: str, port: int, token_file: str) -> None:
    """写一份只含旧后端的临时 bridge 配置，供 sync pull 精确指向旧 runtime。

    默认 ``backends.json`` 的 ``colab`` 指向代理 ``:19000``；Stop 前代理目标
    已经切到 warm，用它拉会拉到新 runtime。这里直连旧后端的 relay 端口。
    """
    doc = {
        "backends": [
            {
                "name": backend,
                "url": f"http://{PROXY_HOST}:{int(port)}",
                "token_file": token_file,
                "exec": True,
                "session": True,
                "max_concurrent": 2,
            }
        ],
        "path_map": {},
    }
    path.write_text(json.dumps(doc, ensure_ascii=False))


# ── 隔离工作目录（/work/<lane>、/tmp/lane-…）─────────────────────────────


def _normalize_isolation_path(
    path: Any, roots: Iterable[str] | None = None
) -> str | None:
    """校验一个远端绝对目录路径；非法/根目录/越界返回 None。

    只接受规范化的绝对 POSIX 路径，拒绝 ``..``、NUL/换行和根目录本身。
    显式给出 ``roots`` 时还要求路径位于其中一个根之下（不是根本身）。
    """
    raw = str(path or "").strip()
    if not raw.startswith("/") or any(ch in raw for ch in ("\x00", "\n", "\r")):
        return None
    # 必须在 normpath 之前查 ..：``/bad/../x`` 规范化后是 ``/x``，事后查不到。
    if ".." in Path(raw).parts:
        return None
    norm = os.path.normpath(raw)
    if norm in ("", "/"):
        return None
    if ".." in Path(norm).parts:
        return None
    if roots:
        allowed = tuple(str(root).rstrip("/") for root in roots if str(root).strip())
        if not any(norm.startswith(root + "/") for root in allowed):
            return None
    return norm


def parse_isolation_scan(text: str, roots: Iterable[str] | None = None) -> list[dict[str, Any]]:
    """解析旧 runtime 扫描器的带标记 JSON lines。

    只解析两个标记之间的行；标记外的 bridge/serve 日志、标记缺失、坏 JSON
    全部忽略。路径做绝对路径/越界校验，按规范化路径去重，按 mtime 倒序。
    """
    records: dict[str, dict[str, Any]] = {}
    inside = False
    for line in str(text or "").splitlines():
        stripped = line.strip()
        if stripped == _ISOLATION_SCAN_BEGIN:
            inside = True
            continue
        if stripped == _ISOLATION_SCAN_END:
            break
        if not inside or not stripped:
            continue
        try:
            doc = json.loads(stripped)
        except (TypeError, ValueError):
            continue
        if not isinstance(doc, dict):
            continue
        path = _normalize_isolation_path(doc.get("path"), roots)
        if path is None:
            continue
        try:
            mtime = float(doc.get("mtime") or 0)
        except (TypeError, ValueError):
            mtime = 0.0
        gits = doc.get("git")
        if not isinstance(gits, list):
            gits = []
        record = {
            "path": path,
            "source": "scan",
            "mtime": mtime,
            "git": [str(item) for item in gits if isinstance(item, str)][:4],
        }
        previous = records.get(path)
        if previous is None or mtime >= float(previous.get("mtime") or 0):
            records[path] = record
    return sorted(records.values(), key=lambda rec: (-float(rec.get("mtime") or 0), rec["path"]))


def isolation_roots_from_env(
    default: Iterable[str] = DEFAULT_ISOLATION_ROOTS,
    env: dict[str, str] | None = None,
) -> tuple[str, ...]:
    """读 ``COLAB_RESCUE_ISOLATION_ROOTS``（冒号分隔）；空串表示关闭。

    未设置时用默认 ``/work:/tmp``。非法项（相对路径、根目录、越界）丢弃，
    保留其余合法根；全非法等价于关闭，避免把整个 ``/`` 拉回来。
    """
    source = os.environ if env is None else env
    raw = source.get("COLAB_RESCUE_ISOLATION_ROOTS")
    if raw is None:
        values = list(default)
    elif not str(raw).strip():
        return ()
    else:
        values = str(raw).split(":")
    roots: list[str] = []
    for value in values:
        norm = _normalize_isolation_path(value)
        if norm is not None and norm not in roots:
            roots.append(norm)
    return tuple(roots)


def _scan_isolation_dirs(
    *,
    run: Callable[..., Any],
    bridge_bin: str,
    cfg_path: Path,
    backend: str,
    roots: Iterable[str],
    since: float,
    timeout_s: float,
) -> list[dict[str, Any]]:
    """在旧 runtime 上跑只读扫描器，返回候选隔离目录；任何失败返回 []。

    走 ``bridge exec -backend <旧后端>`` 直连 old relay 端口，而不是代理
    target（Stop 前代理已切到 warm）。扫描器只读目录元数据，不创建/删除
    远端文件；``bridge exec`` 的准入失败（例如租约已 draining）也只回退，
    不抛异常、不阻塞后续 sync pull。
    """
    root_list = [root for root in (str(x).rstrip("/") for x in roots) if root]
    if not root_list or float(timeout_s) <= 0:
        return []
    timeout_i = int(max(1.0, min(float(timeout_s), 60.0)))
    cmd = [
        bridge_bin,
        "exec",
        "-config",
        str(cfg_path),
        "-backend",
        backend,
        "-cwd",
        "/tmp",
        "-timeout",
        str(timeout_i),
        "-tasks",
        "off",
        "--",
        "python3",
        "-c",
        _ISOLATION_SCAN_PY,
        str(float(since)),
        *root_list,
    ]
    # 扫描是只读的抢救动作，必须能在 Stop 时还会话/租约已被标 draining 的旧
    # runtime 上跑：把 bridge 的 leases.json 指到临时空文件，避免本地旧租约
    # 的 draining 标志把这次 read-only exec 挡掉。健康/过期/内存等其它准入
    # 仍由 bridge 照常判定；失败也只回退，不会写远端。
    env = os.environ.copy()
    env["BRIDGE_LEASES"] = str(cfg_path.with_name("scan-leases.json"))
    try:
        proc = run(
            cmd,
            capture_output=True,
            timeout=max(1.0, float(timeout_s)),
            env=env,
        )
    except Exception as exc:  # noqa: BLE001 — 扫描失败只回退，不阻塞抢救
        logger.warning("rescue_scan_failed backend=%s error=%s", backend, type(exc).__name__)
        return []
    if int(getattr(proc, "returncode", 1)) != 0:
        logger.warning(
            "rescue_scan_failed backend=%s rc=%s",
            backend,
            int(getattr(proc, "returncode", 1)),
        )
        return []
    raw = getattr(proc, "stdout", b"") or b""
    text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
    try:
        return parse_isolation_scan(text, root_list)
    except Exception:  # noqa: BLE001 — 解析失败也只回退
        return []


def _isolation_top(path: str, roots: Iterable[str]) -> str | None:
    """把转录里出现的任意深路径收成根下顶层目录；不像工作目录的返回 None。"""
    norm = _normalize_isolation_path(path, roots)
    if norm is None:
        return None
    for root in roots:
        root = str(root).rstrip("/")
        prefix = root + "/"
        if not norm.startswith(prefix):
            continue
        name = norm[len(prefix):].split("/", 1)[0]
        if (
            not name
            or name.startswith(".")
            or name in _ISOLATION_SKIP_NAMES
            or name.startswith(("hsperfdata_", "pulse-", "snap-", "systemd-private-"))
        ):
            return None
        if root == "/tmp" and not any(token in name.lower() for token in _ISOLATION_NAME_HINTS):
            return None
        return prefix + name
    return None


def _transcript_isolation_candidates(
    pi_root: Path,
    roots: Iterable[str],
    *,
    max_files: int = 32,
    max_bytes: int = 8 << 20,
) -> list[str]:
    """从已拉回的 Pi JSONL 转录里找 ``/work``/``/tmp`` 路径，作为扫描兜底。

    Stop 时旧后端可能已进入 draining，``bridge exec`` 扫描会被准入拒绝；
    但 Pi 转录在抢救第一步已经拉回本地。转录里出现过的隔离目录（agent
    自己 ``mkdir``/``cd`` 的路径）通常就是它这一轮的工作目录，因此即使扫描
    失败也能补拉。只做保守的顶层收敛：``/tmp`` 下必须名字像 lane/colab 等，
    避免把测试 fixture 里的随机临时路径全拉回来；读取上限 32 个文件/8 MiB。
    """
    roots = tuple(str(root).rstrip("/") for root in roots if str(root).strip())
    if not roots or max_files <= 0 or max_bytes <= 0:
        return []
    root = Path(pi_root)
    if not root.is_dir():
        return []
    try:
        files = sorted(root.rglob("*.jsonl"), key=lambda item: str(item))[:max_files]
    except OSError:
        return []
    pattern = re.compile(r"/(?:work|tmp)/[A-Za-z0-9._-][A-Za-z0-9._/-]*")
    found: set[str] = set()
    budget = int(max_bytes)
    for path in files:
        if budget <= 0:
            break
        try:
            with path.open("r", encoding="utf-8", errors="ignore") as handle:
                text = handle.read(min(budget, 4 << 20))
        except OSError:
            continue
        budget -= min(len(text.encode("utf-8", errors="ignore")), budget)
        for match in pattern.finditer(text):
            top = _isolation_top(match.group(0).rstrip("/"), roots)
            if top is not None:
                found.add(top)
    return sorted(found)


def _isolation_dest(dest: Path, source: str) -> Path:
    """隔离目录落点：``<rescue>/isolation/work/lane-x``（保留根层级）。"""
    parts = [part for part in source.split("/") if part]
    return dest.joinpath(ISOLATION_DIRNAME, *parts)


def rescue_workspace_before_stop(
    lease_id: str,
    backend: str,
    *,
    bridge_bin: str,
    token_file: str,
    port: int,
    dest_root: str | Path,
    repo_names: Iterable[str] | None = None,
    home_root: str | Path | None = None,
    isolation_roots: Iterable[str] | None = None,
    isolation_dirs: Iterable[str] | None = None,
    isolation_since: float | None = None,
    timeout_s: float = DEFAULT_RESCUE_TIMEOUT_S,
    per_repo_timeout_s: float = DEFAULT_PER_REPO_TIMEOUT_S,
    run: Callable[..., Any] | None = None,
    clock: Callable[[], float] | None = None,
) -> dict[str, Any] | None:
    """Stop 旧租约前，把旧 runtime 的 Pi 会话、隔离目录与工作区拉回控制面。

    执行顺序：Pi 会话文件（体积小、价值最高）→ 隔离目录（``/work/*`` 与
    ``/tmp/*`` 里 agent 自建的 lane/工作目录）→ 已知工作区仓库；共用同一个
    总 deadline（``timeout_s``），到点即放弃余项。

    落点：``<dest_root>/<lease_id>/<UTC 时间戳>/``——**带租约 id 与时间戳的新
    目录，不写控制面在用的工作区**，因此绝不会覆盖控制面已有的（可能更新的）
    内容。下含 ``pi-sessions/``（``/tmp/.pi/agent/sessions`` 的原样拉取）、
    ``isolation/<root>/<dir>/``（每个隔离目录整棵，含 ``.git``，未提交改动与
    未推送 commit 都在里面）、``workspaces/<dir>/``（每个工作区一个子目录）、
    ``MANIFEST.json``（与 summary 同内容，含隔离目录扫描/拉取结果）。

    隔离目录来源（可叠加）：

    * ``isolation_dirs`` 显式路径（调用方已知的 lane 目录，始终优先）；
    * 活会话 CWD 的 ``/work``/``/tmp`` 顶层目录（``bridge session ps``）；
    * 旧 runtime 上的只读扫描：``isolation_roots`` 下的顶层目录（``/work``
      全收非基础设施目录；``/tmp`` 只收名字像 lane、或带 git 仓库且最近改过
      的目录）。扫描用 ``bridge exec`` 直连旧后端端口，失败只回退到前两类，
      绝不阻塞 Stop。

    工作区清单：``repo_names`` 显式给出时只用它（``cwd_source="explicit"``）；
    否则主路径是 ``bridge session ps`` 的活会话 CWD 顶层目录，与
    ``discover_workspace_repos`` 的结果取并集（``cwd_source="session-ps"``）；
    ps 拿不到（失败、超时、空表）时回退到只用仓库清单（``cwd_source=
    "fallback-repos"``）。清单上限 20 个目录，超了记 ``skipped``（too-many-dirs）。

    只拉清单内的目录，不拉整个 ``/work`` 或整个 ``/tmp``。总预算 ``timeout_s``，
    单项 ``per_repo_timeout_s``，到点即放弃。任何失败（超时、目录过大、网络断、
    远端没响应、bridge 二进制缺失）只记日志并继续下一个/直接返回，**绝不抛出**。
    返回的 summary 供控制器记 outcome；bridge 二进制缺失或整体异常时返回 None。
    """
    run = run or subprocess.run
    clock = clock or time.time
    dest_root = Path(dest_root).expanduser()
    roots = tuple(
        root
        for root in (
            _normalize_isolation_path(item) for item in (isolation_roots or ())
        )
        if root is not None
    )
    summary: dict[str, Any] = {
        "ok": [],
        "failed": [],
        "skipped": [],
        "dest": "",
        "cwd_source": "fallback-repos",
        "pi_sessions_ok": False,
        "pi_sessions_status": "skipped",
        "pi_sessions_files": 0,
        "pi_sessions_bytes": 0,
        "isolation_ok": [],
        "isolation_failed": [],
        "isolation_skipped": [],
        "isolation_source": "",
        "isolation_candidates": [],
    }
    tmpdir: Path | None = None
    try:
        if not bridge_bin:
            logger.warning(
                "rescue_skip lease_id=%s backend=%s reason=no-bridge-bin", lease_id, backend
            )
            return None
        dest = dest_root / str(lease_id) / _utc_stamp(clock())
        summary["dest"] = str(dest)
        tmpdir = Path(tempfile.mkdtemp(prefix="colab-rescue-"))
        cfg_path = tmpdir / "backends.json"
        _write_backend_config(cfg_path, backend=backend, port=port, token_file=token_file)

        deadline = clock() + max(0.0, float(timeout_s))

        # ① Pi 会话文件先拉：sync pull 不走准入（显式 -backend 直接取后端，
        # 不做 preflight、不占会话槽位），执行端 AllowedRoots 含 /tmp。
        pi_dest = dest / PI_SESSIONS_DIRNAME
        remaining = deadline - clock()
        if remaining <= 0:
            logger.warning(
                "rescue_skip lease_id=%s backend=%s item=pi-sessions reason=deadline",
                lease_id,
                backend,
            )
        else:
            try:
                pi_dest.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                summary["pi_sessions_status"] = "failed"
                logger.warning(
                    "rescue_failed lease_id=%s backend=%s item=pi-sessions stage=mkdir error=%s",
                    lease_id,
                    backend,
                    type(exc).__name__,
                )
            else:
                try:
                    rc = _sync_pull(
                        run=run,
                        bridge_bin=bridge_bin,
                        dest=pi_dest,
                        cfg_path=cfg_path,
                        backend=backend,
                        source=PI_SESSIONS_REMOTE_DIR,
                        timeout_s=min(float(per_repo_timeout_s), max(1.0, remaining)),
                    )
                except subprocess.TimeoutExpired:
                    summary["pi_sessions_status"] = "failed"
                    logger.warning(
                        "rescue_failed lease_id=%s backend=%s item=pi-sessions reason=timeout",
                        lease_id,
                        backend,
                    )
                except Exception as exc:  # noqa: BLE001 — 单项失败不影响工作区
                    summary["pi_sessions_status"] = "failed"
                    logger.warning(
                        "rescue_failed lease_id=%s backend=%s item=pi-sessions error=%s",
                        lease_id,
                        backend,
                        type(exc).__name__,
                    )
                else:
                    if rc == 0:
                        summary["pi_sessions_ok"] = True
                        summary["pi_sessions_status"] = "ok"
                        files, nbytes = _count_tree(pi_dest)
                        summary["pi_sessions_files"] = files
                        summary["pi_sessions_bytes"] = nbytes
                        logger.info(
                            "rescue_ok lease_id=%s backend=%s item=pi-sessions files=%s bytes=%s",
                            lease_id,
                            backend,
                            files,
                            nbytes,
                        )
                    else:
                        summary["pi_sessions_status"] = "failed"
                        logger.warning(
                            "rescue_failed lease_id=%s backend=%s item=pi-sessions rc=%s",
                            lease_id,
                            backend,
                            rc,
                        )

        # ② 工作区清单：活会话 CWD 为主，控制面仓库清单为辅/回退。
        ps_dirs: list[str] = []
        ps_attempted = False
        if repo_names is not None:
            repos = [r for r in repo_names if r]
            summary["cwd_source"] = "explicit"
        else:
            root = Path(home_root).expanduser() if home_root else Path.home()
            discovered = discover_workspace_repos(root)
            remaining = deadline - clock()
            if remaining > 0:
                ps_dirs = _session_ps_dirs(
                    run=run,
                    bridge_bin=bridge_bin,
                    cfg_path=cfg_path,
                    backend=backend,
                    timeout_s=min(SESSION_PS_TIMEOUT_S, max(1.0, remaining)),
                    roots=("/work", "/tmp"),
                )
                ps_attempted = True
            cwds = [path[len("/work/"):] for path in ps_dirs if path.startswith("/work/")]
            if cwds:
                summary["cwd_source"] = "session-ps"
                repos = sorted(set(cwds) | set(discovered))
            else:
                summary["cwd_source"] = "fallback-repos"
                repos = discovered
        if len(repos) > MAX_RESCUE_DIRS:
            excess = repos[MAX_RESCUE_DIRS:]
            repos = repos[:MAX_RESCUE_DIRS]
            summary["skipped"].extend(excess)
            logger.warning(
                "rescue_skip lease_id=%s backend=%s reason=too-many-dirs count=%s",
                lease_id,
                backend,
                len(excess),
            )
        if not repos:
            logger.info("rescue_skip lease_id=%s backend=%s reason=no-repos", lease_id, backend)

        # ③ 隔离目录：显式路径 + 活会话 /tmp CWD + 旧 runtime 只读扫描。
        # 这一步专门补“不在仓库/Session CWD 清单里、轮转后整棵消失”的
        # /work/<lane> 与 /tmp 工作目录。
        isolation_records: dict[str, dict[str, Any]] = {}
        isolation_sources: set[str] = set()

        def _add_isolation(
            path: Any,
            source: str,
            *,
            mtime: float = 0.0,
            gits: Iterable[str] = (),
        ) -> None:
            norm = _normalize_isolation_path(path, roots or None)
            if norm is None or norm in isolation_records:
                return
            isolation_records[norm] = {
                "path": norm,
                "source": source,
                "mtime": float(mtime),
                "git": [str(item) for item in gits][:4],
            }
            isolation_sources.add(source)

        for path in isolation_dirs or ():
            _add_isolation(path, "explicit")

        if roots:
            if not ps_attempted:
                remaining = deadline - clock()
                if remaining > 0:
                    ps_dirs = _session_ps_dirs(
                        run=run,
                        bridge_bin=bridge_bin,
                        cfg_path=cfg_path,
                        backend=backend,
                        timeout_s=min(SESSION_PS_TIMEOUT_S, max(1.0, remaining)),
                        roots=roots,
                    )
            for path in ps_dirs:
                if any(path == root or path.startswith(root + "/") for root in roots):
                    _add_isolation(path, "session")

            remaining = deadline - clock()
            if remaining > 0:
                since = (
                    float(isolation_since)
                    if isolation_since is not None
                    else clock() - ISOLATION_RECENT_S
                )
                scanned = _scan_isolation_dirs(
                    run=run,
                    bridge_bin=bridge_bin,
                    cfg_path=cfg_path,
                    backend=backend,
                    roots=roots,
                    since=since,
                    timeout_s=min(ISOLATION_SCAN_TIMEOUT_S, max(1.0, remaining)),
                )
                for record in scanned:
                    _add_isolation(
                        record.get("path"),
                        "scan",
                        mtime=float(record.get("mtime") or 0),
                        gits=record.get("git") or (),
                    )

            # 扫描被 draining 拒绝时的兜底：从已拉回的 Pi 转录里找路径。
            # 这一步不依赖旧 runtime 还在接 exec，Stop 后也仍可用。
            try:
                transcript_dirs = _transcript_isolation_candidates(pi_dest, roots)
            except Exception:  # noqa: BLE001 — 转录解析失败只少一路来源
                transcript_dirs = []
            for path in transcript_dirs:
                _add_isolation(path, "transcript")

        # 已经在工作区清单里的 /work/<repo> 不重复拉：workspaces/ 下已有。
        workspace_paths = {f"/work/{repo}" for repo in repos}
        isolation_candidates = [
            record
            for path, record in isolation_records.items()
            if path not in workspace_paths
        ]
        if len(isolation_candidates) > MAX_ISOLATION_DIRS:
            excess = isolation_candidates[MAX_ISOLATION_DIRS:]
            isolation_candidates = isolation_candidates[:MAX_ISOLATION_DIRS]
            summary["isolation_skipped"].extend(record["path"] for record in excess)
            logger.warning(
                "rescue_skip lease_id=%s backend=%s item=isolation reason=too-many-dirs count=%s",
                lease_id,
                backend,
                len(excess),
            )
        summary["isolation_source"] = "+".join(sorted(isolation_sources))
        summary["isolation_candidates"] = isolation_candidates
        if not isolation_candidates:
            if roots:
                logger.info(
                    "rescue_skip lease_id=%s backend=%s item=isolation reason=no-candidates",
                    lease_id,
                    backend,
                )
        else:
            logger.info(
                "rescue_scan lease_id=%s backend=%s candidates=%s source=%s",
                lease_id,
                backend,
                len(isolation_candidates),
                summary["isolation_source"],
            )

        # 隔离目录优先，但给工作区仓库留一点预算，避免 lane 目录把常用仓库
        # 抢救全部饿死。没有候选时不多取 clock()，保持旧路径行为不变。
        isolation_deadline = deadline
        if isolation_candidates and repos:
            remaining = deadline - clock()
            reserve = min(WORKSPACE_RESERVE_S, max(0.0, remaining * 0.25))
            isolation_deadline = deadline - reserve

        for record in isolation_candidates:
            source_path = str(record["path"])
            remaining = isolation_deadline - clock()
            if remaining <= 0:
                summary["isolation_skipped"].append(source_path)
                logger.warning(
                    "rescue_skip lease_id=%s backend=%s item=isolation path=%s reason=deadline",
                    lease_id,
                    backend,
                    source_path,
                )
                continue
            iso_dest = _isolation_dest(dest, source_path)
            try:
                iso_dest.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                summary["isolation_failed"].append(source_path)
                logger.warning(
                    "rescue_failed lease_id=%s backend=%s item=isolation path=%s stage=mkdir error=%s",
                    lease_id,
                    backend,
                    source_path,
                    type(exc).__name__,
                )
                continue
            try:
                rc = _sync_pull(
                    run=run,
                    bridge_bin=bridge_bin,
                    dest=iso_dest,
                    cfg_path=cfg_path,
                    backend=backend,
                    source=source_path,
                    timeout_s=min(float(per_repo_timeout_s), max(1.0, remaining)),
                )
                if rc == 0:
                    summary["isolation_ok"].append(source_path)
                    logger.info(
                        "rescue_ok lease_id=%s backend=%s item=isolation path=%s",
                        lease_id,
                        backend,
                        source_path,
                    )
                else:
                    summary["isolation_failed"].append(source_path)
                    logger.warning(
                        "rescue_failed lease_id=%s backend=%s item=isolation path=%s rc=%s",
                        lease_id,
                        backend,
                        source_path,
                        rc,
                    )
            except subprocess.TimeoutExpired:
                summary["isolation_failed"].append(source_path)
                logger.warning(
                    "rescue_failed lease_id=%s backend=%s item=isolation path=%s reason=timeout",
                    lease_id,
                    backend,
                    source_path,
                )
            except Exception as exc:  # noqa: BLE001 — 单目录失败不影响其余
                summary["isolation_failed"].append(source_path)
                logger.warning(
                    "rescue_failed lease_id=%s backend=%s item=isolation path=%s error=%s",
                    lease_id,
                    backend,
                    source_path,
                    type(exc).__name__,
                )

        # ④ 工作区仓库：沿用原行为（活会话 CWD ∪ 控制面仓库清单）。
        for repo in repos:
            remaining = deadline - clock()
            if remaining <= 0:
                summary["skipped"].append(repo)
                logger.warning(
                    "rescue_skip lease_id=%s backend=%s repo=%s reason=deadline",
                    lease_id,
                    backend,
                    repo,
                )
                continue
            repo_dest = dest / WORKSPACES_DIRNAME / repo
            try:
                repo_dest.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                summary["failed"].append(repo)
                logger.warning(
                    "rescue_failed lease_id=%s backend=%s repo=%s stage=mkdir error=%s",
                    lease_id,
                    backend,
                    repo,
                    type(exc).__name__,
                )
                continue
            try:
                rc = _sync_pull(
                    run=run,
                    bridge_bin=bridge_bin,
                    dest=repo_dest,
                    cfg_path=cfg_path,
                    backend=backend,
                    source=f"/work/{repo}",
                    timeout_s=min(float(per_repo_timeout_s), max(1.0, remaining)),
                )
                if rc == 0:
                    summary["ok"].append(repo)
                    logger.info("rescue_ok lease_id=%s backend=%s repo=%s", lease_id, backend, repo)
                else:
                    summary["failed"].append(repo)
                    logger.warning(
                        "rescue_failed lease_id=%s backend=%s repo=%s rc=%s",
                        lease_id,
                        backend,
                        repo,
                        rc,
                    )
            except subprocess.TimeoutExpired:
                summary["failed"].append(repo)
                logger.warning(
                    "rescue_failed lease_id=%s backend=%s repo=%s reason=timeout",
                    lease_id,
                    backend,
                    repo,
                )
            except Exception as exc:  # noqa: BLE001 — 单仓失败不影响其余
                summary["failed"].append(repo)
                logger.warning(
                    "rescue_failed lease_id=%s backend=%s repo=%s error=%s",
                    lease_id,
                    backend,
                    repo,
                    type(exc).__name__,
                )
        try:
            dest.mkdir(parents=True, exist_ok=True)
            (dest / MANIFEST_FILENAME).write_text(
                json.dumps(summary, ensure_ascii=False, indent=2)
            )
        except OSError as exc:
            logger.warning(
                "rescue_manifest_failed lease_id=%s backend=%s error=%s",
                lease_id,
                backend,
                type(exc).__name__,
            )
        return summary
    except Exception as exc:  # noqa: BLE001 — 抢救整体失败也绝不能向上抛
        logger.warning(
            "rescue_aborted lease_id=%s backend=%s error=%s", lease_id, backend, type(exc).__name__
        )
        return None
    finally:
        if tmpdir is not None:
            shutil.rmtree(tmpdir, ignore_errors=True)


def make_pre_stop_rescue(
    *,
    bridge_bin: str,
    token_file: str,
    dest_root: str | Path,
    host: str = PROXY_HOST,
    timeout_s: float = DEFAULT_RESCUE_TIMEOUT_S,
    per_repo_timeout_s: float = DEFAULT_PER_REPO_TIMEOUT_S,
    rotation_config_path: str | Path | None = None,
    isolation_roots: Iterable[str] | None = None,
    isolation_dirs: Iterable[str] | None = None,
    isolation_since: float | None = None,
    run: Callable[..., Any] | None = None,
) -> Callable[[str, str, str], dict[str, Any] | None]:
    """构造 ``pre_stop_rescue(lease_id, backend, account="") -> dict | None``，供控制器在 Stop 前调用。

    legacy 租约名（如 ``colab``）按 account 解析到 relay 端口（见
    ``resolve_backend_port``）。返回 ``rescue_workspace_before_stop`` 的
    summary（原样，供控制器记录 outcome；含 Pi 会话文件拉取结果、隔离目录与
    工作区清单）；未知后端/异常时返回 ``None``。``isolation_roots`` 默认不
    扫描（空），生产在 ``admin_app`` 传 ``DEFAULT_ISOLATION_ROOTS``；也可用
    ``isolation_dirs`` 显式给出已知 lane 目录。

    内部已做整体 try/except：任何异常只记日志。控制器侧还会再包一层，
    两道保险保证抢救失败不会阻塞 Stop。
    """
    ports = backend_ports(rotation_config_path)
    accounts = _load_accounts(rotation_config_path)
    token_file = token_file or str(Path.home() / ".config" / "bridge" / "colab.token")

    def rescue(lease_id: str, backend: str, account: str = "") -> dict[str, Any] | None:
        try:
            port = resolve_backend_port(backend, account, ports=ports, accounts=accounts)
            if port is None:
                logger.warning(
                    "rescue_skip lease_id=%s backend=%s reason=unknown-backend", lease_id, backend
                )
                return None
            return rescue_workspace_before_stop(
                lease_id,
                backend,
                bridge_bin=bridge_bin,
                token_file=token_file,
                port=port,
                dest_root=dest_root,
                isolation_roots=isolation_roots,
                isolation_dirs=isolation_dirs,
                isolation_since=isolation_since,
                timeout_s=timeout_s,
                per_repo_timeout_s=per_repo_timeout_s,
                run=run,
            )
        except Exception as exc:  # noqa: BLE001 — 绝不向上抛
            logger.warning(
                "rescue_aborted lease_id=%s backend=%s error=%s",
                lease_id,
                backend,
                type(exc).__name__,
            )
            return None

    return rescue
