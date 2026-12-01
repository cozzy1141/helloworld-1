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
   再按活会话 CWD（``bridge session ps``，拿不到时回退到控制面仓库清单）把
   ``/work/<dir>`` 的工作区拉回控制面 ``<dest_root>/<lease_id>/<UTC 时间戳>/``
   （下含 ``pi-sessions/``、``workspaces/<dir>/``、``MANIFEST.json``）。任何失败
   只记日志，绝不阻塞 Stop；只拉清单内的目录，不拉整个 runtime；有总超时上限。
   sync pull 底层是流式 tar.gz，不是原子的：在途追加的 JSONL 可能截断尾行——
   会话发现只读首行 header，不受影响；恢复最多丢在途尾行。

恢复（手动流程，预热自动化是 P2 的活）：先把工作区推回新 runtime，再把
``pi-sessions/*.jsonl`` 推到新 runtime ``/tmp/.pi/agent/sessions/``，校验每
个 JSONL 首行能解析出 ``sessionId``，经 ``codeg_sessions.py resume`` 或 ACP
``session/load`` 续接；失败则走 P1 转录重建。
"""

from __future__ import annotations

import json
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


def parse_session_ps_cwds(text: str) -> list[str]:
    """从 `bridge session ps` 的表格输出里取活会话的顶层 ``/work`` 目录。

    只取 ``ACTIVE`` / ``SUSPENDED`` 会话的 CWD（STATE 在前三列，无空格）；
    ``/work/one-agent/sub`` → ``one-agent``。去重、排序。``/work`` 之外的
    CWD、表头、空表行、ERR 行一律跳过。
    """
    tops: set[str] = set()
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
        if not cwd.startswith("/work/"):
            continue
        top = cwd[len("/work/"):].split("/", 1)[0]
        if top:
            tops.add(top)
    return sorted(tops)


def _session_ps_cwds(
    *,
    run: Callable[..., Any],
    bridge_bin: str,
    cfg_path: Path,
    backend: str,
    timeout_s: float,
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
        return parse_session_ps_cwds(text)
    except Exception:  # noqa: BLE001 — 解析失败也只回退
        return []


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
    timeout_s: float = DEFAULT_RESCUE_TIMEOUT_S,
    per_repo_timeout_s: float = DEFAULT_PER_REPO_TIMEOUT_S,
    run: Callable[..., Any] | None = None,
    clock: Callable[[], float] | None = None,
) -> dict[str, Any] | None:
    """Stop 旧租约前，把旧 runtime 的 Pi 会话文件与工作区拉回控制面。

    执行顺序：Pi 会话文件先拉（体积小、价值最高），再拉工作区；共用同一个
    总 deadline（``timeout_s``），到点即放弃余项。

    落点：``<dest_root>/<lease_id>/<UTC 时间戳>/``——**带租约 id 与时间戳的新
    目录，不写控制面在用的工作区**，因此绝不会覆盖控制面已有的（可能更新的）
    内容。下含 ``pi-sessions/``（``/tmp/.pi/agent/sessions`` 的原样拉取）、
    ``workspaces/<dir>/``（每个工作区一个子目录）、``MANIFEST.json``（与
    summary 同内容，供人工/后续工具直接读）。

    工作区清单：``repo_names`` 显式给出时只用它（``cwd_source="explicit"``）；
    否则主路径是 ``bridge session ps`` 的活会话 CWD 顶层目录，与
    ``discover_workspace_repos`` 的结果取并集（``cwd_source="session-ps"``）；
    ps 拿不到（失败、超时、空表）时回退到只用仓库清单（``cwd_source=
    "fallback-repos"``）。清单上限 20 个目录，超了记 ``skipped``（too-many-dirs）。

    只拉清单内的目录，不拉整个 ``/work``。总预算 ``timeout_s``，单项
    ``per_repo_timeout_s``，到点即放弃。任何失败（超时、目录过大、网络断、
    远端没响应、bridge 二进制缺失）只记日志并继续下一个/直接返回，**绝不抛出**。
    返回的 summary 供控制器记 outcome；bridge 二进制缺失或整体异常时返回 None。
    """
    run = run or subprocess.run
    clock = clock or time.time
    dest_root = Path(dest_root).expanduser()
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
        if repo_names is not None:
            repos = [r for r in repo_names if r]
            summary["cwd_source"] = "explicit"
        else:
            root = Path(home_root).expanduser() if home_root else Path.home()
            discovered = discover_workspace_repos(root)
            remaining = deadline - clock()
            cwds: list[str] = []
            if remaining > 0:
                cwds = _session_ps_cwds(
                    run=run,
                    bridge_bin=bridge_bin,
                    cfg_path=cfg_path,
                    backend=backend,
                    timeout_s=min(SESSION_PS_TIMEOUT_S, max(1.0, remaining)),
                )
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
    run: Callable[..., Any] | None = None,
) -> Callable[[str, str, str], dict[str, Any] | None]:
    """构造 ``pre_stop_rescue(lease_id, backend, account="") -> dict | None``，供控制器在 Stop 前调用。

    legacy 租约名（如 ``colab``）按 account 解析到 relay 端口（见
    ``resolve_backend_port``）。返回 ``rescue_workspace_before_stop`` 的
    summary（原样，供控制器记录 outcome；含 Pi 会话文件拉取结果与工作区清单）；
    未知后端/异常时返回 ``None``。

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
