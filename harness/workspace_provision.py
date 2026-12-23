#!/usr/bin/env python3
"""租约 bootstrap 期工作区仓（bridge / colab-lab / newapi / one-agent / okx）浅克隆。

背景：协作租约轮换后 ``/work`` 是空目录（没有 ``.git``），控制面挂载又只
包含 ``newapi`` 且 ``.git`` 可能缺失；把控制面整包 push 当唯一取码路径已被
证明不可靠。这里在租约 bootstrap 阶段（git 凭据已就绪之后、bridge 启动之前）
按 repo 独立做一次浅克隆：

* 目标：``/work/<repo>``（真实 ``.git`` + origin + 可解析 HEAD）；
* 幂等：已有 ``.git`` 一律跳过，不 fetch/reset，绝不覆盖 lane 脏树/未跟踪文件；
* 降级：单个 repo 失败只记证据（失败原因 + 脱敏截断 ≤300 字符），不拖垮
  bootstrap；其它 repo 照常可用，空仓 lane 仍可走自己的隔离 clone 回退；
* 有界：``--depth 1 --no-tags --single-branch``，超时可配；
* 凭据：只继承调用方 git 配置/credential.helper/insteadOf，不读/不写/不打印
  任何令牌；证据里的错误文本会去掉 URL userinfo 与 token 形态。

本模块只依赖标准库；bootstrap 渲染时把源码 base64 内嵌，因此控制面代码与租约
侧执行的是同一份实现（见 ``colab_templates._WORKSPACE_PROVISION_TEMPLATE``）。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

#: 工作区仓清单（顺序固定：四个既有仓在前，okx 追加在后，保持既有行为）。
#: okx 的派发工作目录是 ``/work/okx``（dispatch folder 62），因此 bootstrap
#: 也必须在这里落下真实 checkout；OKX lane 的隔离工作区仍由
#: ``okx_hygiene.clone_lane()`` 负责（共享 mirror + sparse checkout）。
WORKSPACE_REPOS: tuple[dict[str, str], ...] = (
    {"name": "bridge", "url": "https://github.com/stickland1101/bridge.git"},
    {"name": "colab-lab", "url": "https://github.com/stickland1101/colab-lab.git"},
    {"name": "newapi", "url": "https://github.com/stickland1101/newapi.git"},
    {"name": "one-agent", "url": "https://github.com/stickland1101/one-agent.git"},
    {"name": "okx", "url": "https://github.com/stickland1101/okx.git"},
)
#: 兼容别名：调用方/验收脚本可按名字引用。
REPOS = WORKSPACE_REPOS
REPO_URLS = {item["name"]: item["url"] for item in WORKSPACE_REPOS}

DEFAULT_WORK_ROOT = "/work"
DEFAULT_STATE_REL = ".colab-lab/workspace-provision.json"
DEFAULT_DEPTH = 1
DEFAULT_TIMEOUT_S = 300
ERROR_TEXT_LIMIT = 300
MARKER = "__BRIDGE_WORKSPACE_PROVISION__"
#: 内嵌 provisioning 模块的版本指纹：写入状态/租约元数据，部署新版 harness
#: 后 monitor 据此对存量 active 租约强制重跑一次（避免旧 complete/旧 PARTIAL
#: 状态永久挡住新版修复）。修改本模块行为时同步 bump。
PROVISION_VERSION = "provision-broker403-audit-20261222.1"

#: bridge cred-broker 七值（与 harness/gitcred_capability.py 同源）。provisioning
#: 内嵌进租约 bootstrap，不能依赖控制面模块，故这里保留同一份最小解析/续期。
CAPABILITY_KEYS = (
    "BRIDGE_CRED_URL",
    "BRIDGE_CRED_TOKEN",
    "BRIDGE_CRED_EXPIRES",
    "BRIDGE_CRED_MAX_EXPIRES",
    "BRIDGE_CRED_ID",
    "BRIDGE_CRED_LANE",
    "BRIDGE_CRED_LEASE",
)
LEASE_ENV_FILE_ENV = "BRIDGE_CRED_LEASE_ENV_FILE"
#: 租约 kernel 内的 capability staging 目录（与 gitcred_capability 同源）。
#: 控制面注入时把 lane.env 与 per-repo lane-<repo>.env 写到这里，并把
#: BRIDGE_CRED_LEASE_ENV_FILE 指向它；显式变量缺失时也要能发现 staged 文件。
REPO_ENV_STAGE_DIR = "/tmp/.colab-lab/cred-broker"
LEASE_ENV_DEFAULT_PATHS = (
    "/home/colab/.local/state/bridge/cred-broker/lane.env",
    "/home/collin/.local/state/bridge/cred-broker/lane.env",
    REPO_ENV_STAGE_DIR + "/lane.env",
)
#: 非写入的自服务核对接口（GET /v1/capability/self，只读 token 自身坐标）。
CAPABILITY_SELF_PATH = "/v1/capability/self"
CAPABILITY_SELF_TIMEOUT_S = 1.5
_CAPABILITY_SELF_CACHE: dict[str, Any] = {}
ADMIN_SOCKET_ENV = "BRIDGE_CRED_ADMIN_SOCKET"
ADMIN_SOCKET_DEFAULT_PATHS = (
    "/home/colab/.local/state/bridge/cred-broker/admin.sock",
    "/home/collin/.local/state/bridge/cred-broker/admin.sock",
)
ADMIN_SOCKET_CANDIDATES = ADMIN_SOCKET_DEFAULT_PATHS
BRIDGE_BIN_CANDIDATES = (
    "/opt/bridge-bin/bridge",
    "/usr/local/bin/bridge",
)
DECLARATION_SPEC_ENVS = ("BRIDGE_CRED_DECLARATION_FILE", "BRIDGE_CRED_LEASE_SPEC")
DECLARATION_SPEC_DEFAULT_PATHS = (
    "/home/colab/.config/bridge/cred-lease.json",
    "/home/collin/.config/bridge/cred-lease.json",
)
LEASE_SPEC_DEFAULT_PATHS = DECLARATION_SPEC_DEFAULT_PATHS
CAPABILITY_HELPER = "!cred-git-helper --direct"
CAPABILITY_HELPER_PATH = "/usr/local/bin/cred-git-helper"
CAPABILITY_ENV_FILE = "COLAB_LEASE_GITCRED_CAPABILITY"
CAPABILITY_RENEW_MARGIN_S = 300.0
CAPABILITY_CLI_TIMEOUT_S = 45

_SECRET_PATTERNS = (
    # URL userinfo: https://user:pass@host -> https://[REDACTED]@host
    (r"(?i)(https?://)([^/\s@]+@)", r"\1[REDACTED]@"),
    (
        r"(?i)\b(authorization|proxy-authorization)\b(\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;\"']+",
        r"\1\2[REDACTED]",
    ),
    (r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}", r"\1 [REDACTED]"),
    (
        r"""(?i)(\b["']?[A-Za-z0-9_-]{0,64}(?:token|secret|password|credential|capability)[A-Za-z0-9_-]{0,64}["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)""",
        r"\1[REDACTED]",
    ),
    (r"\bcb[tak]_[A-Za-z0-9_-]{8,}\b", "[REDACTED]"),
    (
        r"\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|ya29\.[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9_-]{8,})\b",
        "[REDACTED]",
    ),
)


def sanitize_text(text: Any, limit: int = ERROR_TEXT_LIMIT) -> str:
    """去除凭据形态并按字符数截断（默认 ≤300 字符）。"""
    raw = str(text or "")
    for pattern, repl in _SECRET_PATTERNS:
        raw = re.sub(pattern, repl, raw)
    try:
        lim = max(1, int(limit))
    except (TypeError, ValueError):
        lim = ERROR_TEXT_LIMIT
    return raw[:lim]


def _default_env(env: dict[str, str] | None = None) -> dict[str, str]:
    out = dict(os.environ if env is None else env)
    # 禁止交互式用户名/密码提示；保留既有 credential.helper / insteadOf / HOME。
    out["GIT_TERMINAL_PROMPT"] = "0"
    return out


def _parse_iso_time(raw: Any) -> datetime | None:
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _parse_lane_env_text(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for raw_line in str(text or "").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, sep, value = line.partition("=")
        key = key.strip()
        if not sep or key not in CAPABILITY_KEYS:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if value:
            out[key] = value
    return out


def _lease_env_candidate_paths(env: dict[str, str]) -> list[Path]:
    raw = env.get(LEASE_ENV_FILE_ENV)
    if raw is None and env is not os.environ:
        raw = os.environ.get(LEASE_ENV_FILE_ENV)
    if raw is not None and str(raw).strip():
        return [Path(str(raw).strip()).expanduser()]
    return [Path(str(path)).expanduser() for path in LEASE_ENV_DEFAULT_PATHS]


def _read_lane_env_with_path(env: dict[str, str]) -> tuple[dict[str, str], str]:
    for path in _lease_env_candidate_paths(env):
        try:
            return _parse_lane_env_text(path.read_text(encoding="utf-8")), str(path)
        except (OSError, UnicodeError):
            continue
    return {}, ""


def _read_lane_env(env: dict[str, str]) -> dict[str, str]:
    return _read_lane_env_with_path(env)[0]


def _repo_env_filename(repo: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", str(repo or "").strip())
    if not safe or safe in (".", ".."):
        return ""
    return "lane-%s.env" % safe


def _read_repo_lane_env(env: dict[str, str], repo: str) -> tuple[dict[str, str], str]:
    """按 repo 读取 cred-broker 目录下的 lane-<repo>.env（与 lane.env 同目录）。"""
    fname = _repo_env_filename(repo)
    if not fname:
        return {}, ""
    for base in _lease_env_candidate_paths(env):
        candidate = base if base.name == fname else base.parent / fname
        try:
            text = candidate.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            continue
        return _parse_lane_env_text(text), str(candidate)
    return {}, ""


def _complete_capability_pairs(raw: dict[str, str]) -> dict[str, str] | None:
    pairs = {k: str(raw.get(k) or "").strip() for k in CAPABILITY_KEYS}
    if not all(pairs.values()):
        return None
    return pairs


def _normalize_repo_binding(raw: Any) -> str:
    value = str(raw or "").strip().rstrip("/")
    if not value:
        return ""
    tail = value.rsplit("/", 1)[-1]
    if tail.endswith(".git"):
        tail = tail[:-4]
    return tail


def _self_repo_matches(data: dict[str, Any], repo: str) -> bool:
    target = _normalize_repo_binding(repo)
    if not target:
        return False
    status = str(data.get("status") or "").strip().lower()
    if status and status != "active":
        return False
    return _normalize_repo_binding(data.get("repo")) == target


def _capability_self_lookup(
    pairs: dict[str, str],
    env: dict[str, str] | None = None,
    timeout: float | None = None,
) -> dict[str, Any] | None:
    """只读 GET /v1/capability/self；返回 token 自身坐标，不返回/记录 token。

    失败（网络/端点/解析）返回 None，由调用方保留旧的 EXPIRES 兜底逻辑；
    绝不因为自服务接口不可用而阻断 clone。缓存键只保存 sha256，不放原 token。
    """
    del env  # 仅为调用约定统一；请求不继承 shell 代理配置以外的凭据。
    base = str(pairs.get("BRIDGE_CRED_URL") or "").strip().rstrip("/")
    token = str(pairs.get("BRIDGE_CRED_TOKEN") or "").strip()
    if not base or not token or not base.startswith(("http://", "https://")):
        return None
    endpoint = base + CAPABILITY_SELF_PATH
    cache_key = hashlib.sha256((endpoint + "\0" + token).encode("utf-8")).hexdigest()
    if cache_key in _CAPABILITY_SELF_CACHE:
        cached = _CAPABILITY_SELF_CACHE[cache_key]
        return dict(cached) if isinstance(cached, dict) else None
    result: dict[str, Any] | None = None
    try:
        req = urllib.request.Request(
            endpoint,
            headers={
                "Authorization": "Bearer " + token,
                "Accept": "application/json",
                "Cache-Control": "no-store",
            },
            method="GET",
        )
        with urllib.request.urlopen(
            req, timeout=float(CAPABILITY_SELF_TIMEOUT_S if timeout is None else timeout)
        ) as resp:
            status = int(getattr(resp, "status", 200) or 200)
            raw = resp.read(65536) if 200 <= status < 300 else b""
        if 200 <= status < 300 and raw:
            data = json.loads(raw.decode("utf-8"))
            if isinstance(data, dict) and isinstance(data.get("repo"), str):
                result = data
    except Exception:  # noqa: BLE001 — 自服务核对是增强证据，不阻断 clone
        result = None
    if len(_CAPABILITY_SELF_CACHE) >= 64:
        _CAPABILITY_SELF_CACHE.clear()
    _CAPABILITY_SELF_CACHE[cache_key] = result
    return dict(result) if isinstance(result, dict) else None


def _expiry_sort_key(pairs: dict[str, str]) -> float:
    parsed = _parse_iso_time(pairs.get("BRIDGE_CRED_EXPIRES"))
    if parsed is None:
        return 0.0
    return parsed.timestamp()


def _select_repo_capability_pairs(
    env: dict[str, str], repo: str
) -> tuple[dict[str, str] | None, dict[str, Any]]:
    """优先使用该 repo 专属 lane-<repo>.env；缺失/不完整才回落原 generic 逻辑。

    进程 env 是 dispatch 注入的 exact-repo capability（可能绑定 colab-lab），
    不能拿它的 EXPIRES 与 per-repo 文件比较后遮蔽他仓专属凭据。generic 回落
    有两个来源（进程 env / lane.env）且 token 不同时，用 broker 自服务
    GET /v1/capability/self 核对 repo 绑定；端点不可用则保留旧的 EXPIRES 比较。
    """
    loaded, loaded_path = _read_repo_lane_env(env, repo)
    repo_pairs = _complete_capability_pairs(loaded)
    if repo_pairs is not None:
        return repo_pairs, {
            "active": True,
            "keys": 7,
            "source": "repo_env",
            "env_file": loaded_path,
        }
    pairs, meta = _select_capability_pairs(env, repo=repo)
    if pairs is not None and isinstance(meta, dict):
        meta = dict(meta)
        meta.setdefault("source", "lane_or_process_env")
    return pairs, meta


def _select_capability_pairs(
    env: dict[str, str], repo: str | None = None
) -> tuple[dict[str, str] | None, dict[str, Any]]:
    proc = {k: str(env.get(k) or "").strip() for k in CAPABILITY_KEYS}
    loaded, loaded_path = _read_lane_env_with_path(env)
    any_present = any(proc.values()) or bool(loaded)
    if not any_present:
        return None, {"active": False}
    pairs = dict(proc)
    used_loaded = False
    extra: dict[str, Any] = {}
    if any(not pairs[k] for k in CAPABILITY_KEYS):
        merged = dict(loaded)
        for key in CAPABILITY_KEYS:
            if proc[key]:
                merged[key] = proc[key]
        pairs = merged
        used_loaded = bool(loaded)
    else:
        loaded_pairs = _complete_capability_pairs(loaded)
        proc_pairs = _complete_capability_pairs(proc)
        if loaded_pairs is not None and proc_pairs is not None:
            loaded_exp = _parse_iso_time(loaded_pairs.get("BRIDGE_CRED_EXPIRES"))
            proc_exp = _parse_iso_time(proc_pairs.get("BRIDGE_CRED_EXPIRES"))
            candidates = [
                {"source": "process_env", "env_file": "", "pairs": proc_pairs},
                {"source": "lane_env", "env_file": loaded_path, "pairs": loaded_pairs},
            ]
            distinct = any(
                candidates[0]["pairs"].get(k) != candidates[1]["pairs"].get(k)
                for k in ("BRIDGE_CRED_TOKEN", "BRIDGE_CRED_URL", "BRIDGE_CRED_ID")
            )
            chosen = None
            if repo and distinct:
                any_self = False
                for cand in candidates:
                    data = _capability_self_lookup(cand["pairs"], env)
                    if isinstance(data, dict):
                        any_self = True
                        cand["self"] = data
                        cand["self_repo"] = _normalize_repo_binding(data.get("repo"))
                matched = [
                    cand
                    for cand in candidates
                    if isinstance(cand.get("self"), dict)
                    and _self_repo_matches(cand["self"], repo)
                ]
                if matched:
                    chosen = max(matched, key=lambda c: _expiry_sort_key(c["pairs"]))
                    extra = {
                        "self_check": "repo_match",
                        "repo_binding": chosen.get("self_repo", ""),
                    }
                elif any_self:
                    # 所有可核对候选都绑定到其它仓：保留旧的取新兜底，同时把
                    # 不匹配事实写进证据，避免静默 403 无从定位。
                    chosen = (
                        candidates[1]
                        if loaded_exp and proc_exp and loaded_exp > proc_exp
                        else candidates[0]
                    )
                    known = next(
                        cand for cand in candidates if isinstance(cand.get("self"), dict)
                    )
                    extra = {
                        "self_check": "repo_mismatch",
                        "repo_binding": known.get("self_repo", ""),
                    }
                else:
                    extra = {"self_check": "unavailable"}
            if chosen is None:
                chosen = (
                    candidates[1]
                    if loaded_exp and proc_exp and loaded_exp > proc_exp
                    else candidates[0]
                )
            pairs = chosen["pairs"]
            used_loaded = chosen["source"] == "lane_env"
    missing = [k for k in CAPABILITY_KEYS if not str(pairs.get(k) or "").strip()]
    if missing:
        return None, {"active": True, "keys": 0, "missing": missing}
    meta: dict[str, Any] = {
        "active": True,
        "keys": 7,
        "source": "lane_env" if used_loaded else "process_env",
    }
    if used_loaded and loaded_path:
        meta["env_file"] = loaded_path
    meta.update(extra)
    return {k: str(pairs[k]) for k in CAPABILITY_KEYS}, meta


def _capability_freshness(
    pairs: dict[str, str], *, now: float | None = None, margin_s: float = CAPABILITY_RENEW_MARGIN_S
) -> str:
    expires = _parse_iso_time(pairs.get("BRIDGE_CRED_EXPIRES"))
    if expires is None:
        return "expired"
    current = datetime.fromtimestamp(
        time.time() if now is None else float(now), tz=timezone.utc
    )
    if current >= expires:
        return "expired"
    if expires - current <= timedelta(seconds=max(0.0, float(margin_s))):
        return "near_expiry"
    return "fresh"


def _which_in_env(name: str, env: dict[str, str]) -> str:
    path = env.get("PATH") or os.environ.get("PATH") or ""
    try:
        return shutil.which(name, path=path) or ""
    except Exception:  # noqa: BLE001
        return ""


def _resolve_bridge_bin(env: dict[str, str], bridge_bin: str = "") -> str:
    candidates: list[str] = []
    explicit = str(
        bridge_bin or env.get("BRIDGE_BIN") or env.get("BRIDGE_BIN_PATH") or ""
    ).strip()
    if explicit:
        candidates.append(explicit)
    candidates.append("/opt/bridge-bin/bridge")
    found = _which_in_env("bridge", env)
    if found:
        candidates.append(found)
    candidates.append("/usr/local/bin/bridge")
    for item in candidates:
        if item and os.path.isfile(item):
            return item
    if explicit:
        return explicit
    for item in BRIDGE_BIN_CANDIDATES:
        if item:
            return item
    return "bridge"


def _resolve_admin_socket(env: dict[str, str]) -> str:
    raw = env.get(ADMIN_SOCKET_ENV)
    if raw is None and env is not os.environ:
        raw = os.environ.get(ADMIN_SOCKET_ENV)
    candidates: list[str] = []
    if raw is not None and str(raw).strip():
        candidates.append(str(Path(str(raw).strip()).expanduser()))
    for path in ADMIN_SOCKET_DEFAULT_PATHS:
        if path and path not in candidates:
            candidates.append(str(path))
    for item in candidates:
        try:
            if os.path.exists(item):
                return item
        except OSError:
            continue
    return ""


def _resolve_declaration_spec(env: dict[str, str]) -> Path | None:
    for key in DECLARATION_SPEC_ENVS:
        raw = str(env.get(key) or "").strip()
        if raw:
            path = Path(raw).expanduser()
            return path if path.is_file() else None
    for raw in DECLARATION_SPEC_DEFAULT_PATHS:
        path = Path(str(raw)).expanduser()
        if path.is_file():
            return path
    return None


def _parse_capability_json(stdout: str) -> dict[str, Any] | None:
    for raw_line in reversed(str(stdout or "").splitlines()):
        line = raw_line.strip()
        if not line.startswith("{"):
            continue
        try:
            data = json.loads(line)
        except (TypeError, ValueError):
            continue
        if isinstance(data, dict) and (
            "expires_at" in data or "expires" in data or "max_expires_at" in data
        ):
            return data
    return None


def _parse_print_env(stdout: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for raw_line in str(stdout or "").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("{") or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, sep, value = line.partition("=")
        key = key.strip()
        if not sep or key not in CAPABILITY_KEYS:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if value:
            out[key] = value
    return out


def _run_capability_cli(
    argv: list[str], env: dict[str, str]
) -> tuple[int, str, str] | None:
    try:
        proc = subprocess.run(
            argv,
            env=env,
            capture_output=True,
            text=True,
            timeout=CAPABILITY_CLI_TIMEOUT_S,
            check=False,
        )
        return int(proc.returncode), proc.stdout or "", proc.stderr or ""
    except (OSError, subprocess.SubprocessError):
        return None


def _refresh_capability_env(
    pairs: dict[str, str], env: dict[str, str]
) -> tuple[dict[str, str] | None, str, str]:
    """过期/临期时复用既有 bridge cred lease renew/bootstrap 刷新七值。

    仅返回脱敏 reason；token 只经子进程 env 传递，不进 argv/结果/证据。
    """
    bridge = _resolve_bridge_bin(env)
    child = dict(env)
    child.update(pairs)
    if "BRIDGE_CRED_LEASE_BOOTSTRAP" not in child:
        child["BRIDGE_CRED_LEASE_BOOTSTRAP"] = "1"
    socket_path = _resolve_admin_socket(child)
    if socket_path and not str(child.get(ADMIN_SOCKET_ENV) or "").strip():
        child[ADMIN_SOCKET_ENV] = socket_path
    lease = str(pairs.get("BRIDGE_CRED_LEASE") or "").strip()
    lane = str(pairs.get("BRIDGE_CRED_LANE") or "").strip()
    renew_argv = [
        bridge, "cred", "lease", "renew", "-lease", lease, "-lane", lane,
    ]
    if socket_path:
        renew_argv += ["-socket", socket_path]
    renew_reason = "renew_skipped"
    if lease and lane:
        res = _run_capability_cli(renew_argv, child)
        if res is None:
            renew_reason = "bridge_cli_error"
        else:
            rc, out, err = res
            if rc == 0:
                data = _parse_capability_json(out)
                if data is not None:
                    updated = dict(pairs)
                    expires = str(data.get("expires_at") or data.get("expires") or "").strip()
                    if expires:
                        updated["BRIDGE_CRED_EXPIRES"] = expires
                    max_expires = str(
                        data.get("max_expires_at") or data.get("max_expires") or ""
                    ).strip()
                    if max_expires:
                        updated["BRIDGE_CRED_MAX_EXPIRES"] = max_expires
                    cap_id = str(data.get("capability_id") or data.get("id") or "").strip()
                    if cap_id:
                        updated["BRIDGE_CRED_ID"] = cap_id
                    token = str(data.get("token") or "").strip()
                    if token:
                        updated["BRIDGE_CRED_TOKEN"] = token
                    url = str(data.get("url") or "").strip()
                    if url:
                        updated["BRIDGE_CRED_URL"] = url
                    if _capability_freshness(updated) == "fresh":
                        return updated, "renew", ""
                    renew_reason = "renew_not_fresh"
                else:
                    renew_reason = "renew_missing_expires"
            else:
                renew_reason = "renew_rc=%s:%s" % (
                    rc, sanitize_text(err or out or "", 160).strip()
                )
    spec = _resolve_declaration_spec(child)
    if spec is not None:
        bootstrap_argv = [
            bridge,
            "cred",
            "lease",
            "bootstrap",
            "-spec",
            str(spec),
            "-broker-url",
            str(pairs.get("BRIDGE_CRED_URL") or ""),
        ]
        if socket_path:
            bootstrap_argv += ["-socket", socket_path]
        bootstrap_argv.append("-print-env")
        res = _run_capability_cli(bootstrap_argv, child)
        if res is not None:
            rc, out, err = res
            if rc == 0:
                new_pairs = _parse_print_env(out)
                if all(str(new_pairs.get(k) or "").strip() for k in CAPABILITY_KEYS):
                    if _capability_freshness(new_pairs) == "fresh":
                        return new_pairs, "bootstrap", ""
                return None, "", "bootstrap_incomplete_or_stale"
            return None, "", "bootstrap_rc=%s:%s" % (
                rc, sanitize_text(err or out or "", 160).strip()
            )
        return None, "", "bootstrap_cli_error"
    return None, "", renew_reason + ";declaration_file_missing"


def _prepare_capability_env(
    env: dict[str, str], repo: str | None = None
) -> tuple[dict[str, str], dict[str, Any]]:
    """为 clone 准备 fresh capability 七值 + 独立于 HOME .gitconfig 的 helper。

    repo 指定时优先读取该仓专属 lane-<repo>.env；否则沿用 generic
    lane.env/进程 env。过期/临期走 renew/bootstrap → 把七值放进 clone 子进程
    env → 通过 GIT_CONFIG_COUNT 追加 credential.helper=!cred-git-helper --direct
    与 broker pushInsteadOf（fetch 直连，不再导流）。返回元数据只含键数/动作/状态/来源路径，不含任何凭据值。
    """
    if repo is not None:
        pairs, meta = _select_repo_capability_pairs(env, repo)
    else:
        pairs, meta = _select_capability_pairs(env)
    if pairs is None:
        return env, meta
    return _prepare_selected_capability_env(env, pairs, meta)


def _prepare_selected_capability_env(
    env: dict[str, str], pairs: dict[str, str], meta: dict[str, Any]
) -> tuple[dict[str, str], dict[str, Any]]:
    meta = dict(meta)
    state = _capability_freshness(pairs)
    action = "none"
    refresh_error = ""
    if state != "fresh":
        new_pairs, act, reason = _refresh_capability_env(pairs, env)
        if new_pairs is not None:
            pairs = new_pairs
            state = "fresh"
            action = act
        else:
            refresh_error = sanitize_text(reason, 160)
    run_env = dict(env)
    run_env.update(pairs)
    helper = CAPABILITY_HELPER
    helper_found = _which_in_env("cred-git-helper", run_env)
    if not helper_found and os.path.isfile(CAPABILITY_HELPER_PATH):
        helper_found = CAPABILITY_HELPER_PATH
    helper_dir = os.path.dirname(helper_found) if helper_found else os.path.dirname(CAPABILITY_HELPER_PATH)
    if not helper_found:
        helper = CAPABILITY_HELPER
    path_parts = [p for p in str(run_env.get("PATH") or "").split(os.pathsep) if p]
    if helper_dir and helper_dir not in path_parts:
        run_env["PATH"] = os.pathsep.join([helper_dir, *path_parts])
    socket_path = _resolve_admin_socket(run_env)
    if socket_path and not str(run_env.get(ADMIN_SOCKET_ENV) or "").strip():
        run_env[ADMIN_SOCKET_ENV] = socket_path
    entries = [("credential.helper", helper)]
    cred_url = str(pairs.get("BRIDGE_CRED_URL") or "").strip().rstrip("/")
    if (
        cred_url
        and "://" in cred_url
        and "@" not in cred_url.split("://", 1)[1].split("/", 1)[0]
    ):
        entries.append(
            (
                "url.%s/v1/git/git/github/.pushInsteadOf" % cred_url,
                "https://github.com/",
            )
        )
        entries.append(
            (
                "url.%s/v1/git/git/github/.pushInsteadOf" % cred_url,
                "git@github.com:",
            )
        )
    try:
        cfg_idx = max(0, int(str(run_env.get("GIT_CONFIG_COUNT") or "0")))
    except (TypeError, ValueError):
        cfg_idx = 0
    for key, value in entries:
        run_env["GIT_CONFIG_KEY_%d" % cfg_idx] = key
        run_env["GIT_CONFIG_VALUE_%d" % cfg_idx] = value
        cfg_idx += 1
    run_env["GIT_CONFIG_COUNT"] = str(cfg_idx)
    meta.update(
        {
            "active": True,
            "keys": 7,
            "state": state,
            "action": action,
            "helper": helper,
            "helper_found": bool(helper_found),
            "helper_path": helper_found,
            "socket_argv": bool(_resolve_admin_socket(run_env)),
        }
    )
    if refresh_error:
        meta["refresh_error"] = refresh_error
    return run_env, meta


def _run(
    argv: list[str],
    *,
    timeout: float,
    env: dict[str, str],
    runner: Callable[..., Any] | None = None,
) -> Any:
    if runner is not None:
        return runner(argv, timeout=timeout, env=env)
    return subprocess.run(
        argv,
        text=True,
        capture_output=True,
        timeout=timeout,
        env=env,
    )


def _result_text(result: Any, attr: str) -> str:
    value = getattr(result, attr, "")
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value or "")


def _classify_failure(text: str) -> str:
    low = (text or "").lower()
    if any(
        token in low
        for token in (
            "403",
            "401",
            "authentication failed",
            "could not read username",
            "terminal prompts disabled",
            "access denied",
            "invalid username or password",
            "permission denied",
        )
    ):
        return "auth_or_403"
    if "not found" in low or "404" in low or "does not appear to be a git repository" in low:
        return "not_found"
    return "clone_failed"


def _inspect_existing(
    target: Path,
    *,
    timeout: float,
    env: dict[str, str],
    runner: Callable[..., Any] | None = None,
) -> dict[str, str]:
    """只读探测已有 checkout 的 HEAD/origin；失败不抛错。"""
    head, origin = "", ""
    try:
        res = _run(
            ["git", "-C", str(target), "rev-parse", "--verify", "HEAD"],
            timeout=min(timeout, 30), env=env, runner=runner,
        )
        if getattr(res, "returncode", 1) == 0:
            head = _result_text(res, "stdout").strip()
    except Exception:  # noqa: BLE001 — 诊断只读，不影响跳过语义
        pass
    try:
        res = _run(
            ["git", "-C", str(target), "config", "--get", "remote.origin.url"],
            timeout=min(timeout, 30), env=env, runner=runner,
        )
        if getattr(res, "returncode", 1) == 0:
            origin = sanitize_text(_result_text(res, "stdout").strip(), 500)
    except Exception:  # noqa: BLE001
        pass
    return {"head": head, "origin": origin}


def _merge_preserve(src: str, dst: str) -> None:
    """把 clone 出来的文件移入已有非 git 目录；已存在路径一律保留不覆盖。"""
    for entry in os.listdir(src):
        s = os.path.join(src, entry)
        d = os.path.join(dst, entry)
        if os.path.isdir(s) and not os.path.islink(s):
            if not os.path.exists(d) and not os.path.islink(d):
                os.replace(s, d)
            elif os.path.isdir(d) and not os.path.islink(d):
                _merge_preserve(s, d)
                try:
                    os.rmdir(s)
                except OSError:
                    pass
            # 已存在的同名文件/链接：保留 lane 现场，不覆盖。
        elif not os.path.exists(d) and not os.path.islink(d):
            os.replace(s, d)


def _graft_clone(clone_dir: Path, target: Path) -> bool:
    """把已完成克隆移入 target（空目录/不存在直接替换，非空目录保留现场合并）。"""
    if not target.exists() and not target.is_symlink():
        os.replace(str(clone_dir), str(target))
        return True
    if target.is_symlink() or not target.is_dir():
        return False
    if not any(target.iterdir()):
        target.rmdir()
        os.replace(str(clone_dir), str(target))
        return True
    _merge_preserve(str(clone_dir), str(target))
    return (target / ".git").exists()


def _normalize_repos(repos: Any) -> list[dict[str, str]]:
    if repos is None:
        return [dict(item) for item in WORKSPACE_REPOS]
    out: list[dict[str, str]] = []
    for item in repos:
        if isinstance(item, str):
            name = os.path.basename(item.rstrip("/"))
            if name.endswith(".git"):
                name = name[:-4]
            out.append({"name": name, "url": item})
        elif isinstance(item, dict):
            name = str(item.get("name") or "").strip()
            url = str(item.get("url") or item.get("origin") or "").strip()
            if name and url:
                out.append({"name": name, "url": url})
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            out.append({"name": str(item[0]), "url": str(item[1])})
    return out


def provision_workspaces(
    work_root: str = DEFAULT_WORK_ROOT,
    repos: Any = None,
    runner: Callable[..., Any] | None = None,
    state_path: str | None = None,
    *,
    depth: int = DEFAULT_DEPTH,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    env: dict[str, str] | None = None,
    filter_blobs: bool = False,
) -> dict[str, Any]:
    """幂等/有界/单仓隔离地准备工作区仓 checkout；永远返回证据字典不抛单仓错误。"""
    root = Path(str(work_root or DEFAULT_WORK_ROOT))
    repo_defs = _normalize_repos(repos)
    state_file = (
        str(state_path)
        if state_path is not None
        else str(root / DEFAULT_STATE_REL)
    )
    base_env = _default_env(env)
    generic_prepared: tuple[dict[str, str], dict[str, Any]] | None = None
    prepared_cache: dict[str, tuple[dict[str, str], dict[str, Any]]] = {}
    capability_by_repo: dict[str, dict[str, Any]] = {}
    try:
        depth_i = max(1, int(depth))
    except (TypeError, ValueError):
        depth_i = DEFAULT_DEPTH
    try:
        timeout_f = max(1.0, float(timeout_s))
    except (TypeError, ValueError):
        timeout_f = float(DEFAULT_TIMEOUT_S)

    result: dict[str, Any] = {
        "version": PROVISION_VERSION,
        "work_root": str(root),
        "repos": {},
        "provisioned": [],
        "existing": [],
        "failed": [],
        "ok": [],
        "degraded": False,
        "complete": False,
        "depth": depth_i,
        "timestamp": int(time.time()),
    }
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        for spec in repo_defs:
            name = spec["name"]
            entry = {
                "name": name,
                "url": spec["url"],
                "target": str(root / name),
                "status": "failed",
                "reason": "work_root_unwritable",
                "head": "",
                "origin": "",
                "grafted": False,
                "depth": depth_i,
                "error": sanitize_text(f"{type(exc).__name__}: {exc}"),
            }
            result["repos"][name] = entry
            result["failed"].append(name)
        result["degraded"] = bool(result["failed"])
        result["complete"] = not result["failed"]
        return result

    tmp_parent = root / ".colab-lab" / "provision-tmp"
    for spec in repo_defs:
        name = spec["name"]
        url = spec["url"]
        target = root / name
        entry: dict[str, Any] = {
            "name": name,
            "url": sanitize_text(url, 500),
            "target": str(target),
            "status": "",
            "reason": "",
            "head": "",
            "origin": "",
            "grafted": False,
            "depth": depth_i,
            "error": "",
        }
        try:
            repo_pairs, repo_meta = _select_repo_capability_pairs(base_env, name)
            if repo_pairs is None:
                repo_run_env, repo_cap_meta = base_env, dict(repo_meta)
            else:
                identity = hashlib.sha256(
                    (
                        str(repo_pairs.get("BRIDGE_CRED_URL") or "")
                        + "\0"
                        + str(repo_pairs.get("BRIDGE_CRED_TOKEN") or "")
                    ).encode("utf-8")
                ).hexdigest()
                cached = prepared_cache.get(identity)
                if cached is None:
                    cached = _prepare_selected_capability_env(
                        base_env, repo_pairs, repo_meta
                    )
                    prepared_cache[identity] = cached
                repo_run_env, cached_meta = cached
                repo_cap_meta = dict(cached_meta)
                for key in ("source", "env_file", "self_check", "repo_binding"):
                    if key in repo_meta:
                        repo_cap_meta[key] = repo_meta[key]
                if repo_meta.get("source") != "repo_env" and generic_prepared is None:
                    generic_prepared = (repo_run_env, repo_cap_meta)
            capability_by_repo[name] = dict(repo_cap_meta)
            entry["capability"] = dict(repo_cap_meta)

            if (target / ".git").exists():
                info = _inspect_existing(target, timeout=timeout_f, env=repo_run_env, runner=runner)
                entry.update(info)
                entry["status"] = "existing"
                entry["reason"] = "existing_git"
                result["existing"].append(name)
                result["ok"].append(name)
                result["repos"][name] = entry
                continue

            if target.exists() and (
                target.is_symlink() or not target.is_dir()
            ):
                entry["status"] = "failed"
                entry["reason"] = "target_not_directory"
                entry["error"] = sanitize_text("target exists and is not a directory")
                result["failed"].append(name)
                result["repos"][name] = entry
                continue

            try:
                tmp_parent.mkdir(parents=True, exist_ok=True)
            except OSError:
                pass
            tmp_root = tempfile.mkdtemp(prefix=f".{name}.", dir=str(tmp_parent))
            clone_dir = os.path.join(tmp_root, "checkout")
            argv = [
                "git",
                "clone",
                "--depth",
                str(depth_i),
                "--no-tags",
                "--single-branch",
            ]
            if filter_blobs:
                argv += ["--filter=blob:none"]
            argv += [url, clone_dir]
            try:
                try:
                    proc = _run(
                        argv, timeout=timeout_f, env=repo_run_env, runner=runner
                    )
                    rc = int(getattr(proc, "returncode", 1))
                    out = _result_text(proc, "stdout")
                    err = _result_text(proc, "stderr")
                    failure_reason = "" if rc == 0 else _classify_failure(err + "\n" + out)
                    if rc == 0 and not (Path(clone_dir) / ".git").exists():
                        rc = 1
                        failure_reason = "clone_failed"
                        err = err or "clone succeeded without .git"
                except subprocess.TimeoutExpired as exc:
                    rc = -1
                    failure_reason = "timeout"
                    out = _result_text(exc, "stdout")
                    err = _result_text(exc, "stderr") or f"timeout after {timeout_f}s"
                except Exception as exc:  # noqa: BLE001 — 单仓失败降级
                    rc = -1
                    failure_reason = "clone_failed"
                    out, err = "", f"{type(exc).__name__}: {exc}"

                if rc != 0:
                    detail = (err or out or f"git clone rc={rc}").strip()
                    entry["status"] = "failed"
                    entry["reason"] = failure_reason or "clone_failed"
                    entry["error"] = sanitize_text(detail)
                    result["failed"].append(name)
                    result["repos"][name] = entry
                    continue

                head = ""
                try:
                    probe = _run(
                        ["git", "-C", clone_dir, "rev-parse", "--verify", "HEAD"],
                        timeout=min(timeout_f, 30),
                        env=repo_run_env,
                        runner=runner,
                    )
                    if getattr(probe, "returncode", 1) == 0:
                        head = _result_text(probe, "stdout").strip()
                except Exception:  # noqa: BLE001
                    head = ""

                was_existing = target.exists()
                if not _graft_clone(Path(clone_dir), target):
                    entry["status"] = "failed"
                    entry["reason"] = "target_not_directory"
                    entry["error"] = sanitize_text("could not place checkout into target")
                    result["failed"].append(name)
                    result["repos"][name] = entry
                    continue

                entry["status"] = "provisioned"
                entry["reason"] = "grafted" if was_existing else "cloned"
                entry["grafted"] = bool(was_existing)
                entry["head"] = head
                entry["origin"] = sanitize_text(url, 500)
                result["provisioned"].append(name)
                result["ok"].append(name)
                result["repos"][name] = entry
            finally:
                shutil.rmtree(tmp_root, ignore_errors=True)
        except Exception as exc:  # noqa: BLE001 — 绝对不让单仓异常冒泡
            entry["status"] = "failed"
            entry["reason"] = "unexpected_error"
            entry["error"] = sanitize_text(f"{type(exc).__name__}: {exc}")
            if name not in result["failed"]:
                result["failed"].append(name)
            result["repos"][name] = entry

    try:
        if tmp_parent.exists() and not any(tmp_parent.iterdir()):
            tmp_parent.rmdir()
    except OSError:
        pass

    result["degraded"] = bool(result["failed"])
    result["complete"] = bool(not result["failed"] and len(result["ok"]) == len(repo_defs))

    summary: dict[str, Any] = {}
    if generic_prepared is not None and generic_prepared[1].get("active"):
        summary = dict(generic_prepared[1])
    else:
        for meta in capability_by_repo.values():
            if meta.get("active"):
                summary = dict(meta)
                break
    if summary:
        summary["per_repo"] = {n: dict(m) for n, m in capability_by_repo.items()}
        result["capability"] = summary

    if state_file:
        try:
            state_p = Path(state_file)
            state_p.parent.mkdir(parents=True, exist_ok=True)
            tmp_state = str(state_p) + ".tmp"
            with open(tmp_state, "w", encoding="utf-8") as f:
                json.dump(result, f, sort_keys=True, ensure_ascii=False)
                f.write("\n")
            os.replace(tmp_state, str(state_p))
        except OSError:
            pass
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="provision workspace repos into a work root")
    parser.add_argument("--work-root", default=DEFAULT_WORK_ROOT)
    parser.add_argument("--state-path", default=None)
    parser.add_argument("--depth", type=int, default=DEFAULT_DEPTH)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S)
    parser.add_argument(
        "--repo",
        action="append",
        default=None,
        help="override repo as name=url (repeatable)",
    )
    args = parser.parse_args(argv)
    repos = None
    if args.repo:
        repos = []
        for item in args.repo:
            if "=" not in item:
                parser.error("--repo expects name=url")
            name, url = item.split("=", 1)
            repos.append({"name": name, "url": url})
    result = provision_workspaces(
        work_root=args.work_root,
        repos=repos,
        state_path=args.state_path,
        depth=args.depth,
        timeout_s=args.timeout,
    )
    print(MARKER, json.dumps(result, sort_keys=True, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
