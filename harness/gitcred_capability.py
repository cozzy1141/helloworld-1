#!/usr/bin/env python3
"""git 凭据 capability-only 模式（bridge cred-broker 契约的租约侧）。

背景：bridge cred-broker 已按 capability-only 启用（4882 审计 G5）。旧链路把
长期明文 PAT 写到租约的 ``/work/gitcred-stage/.git-credentials``，再让
``/root``、``/tmp`` 的 ``credential.helper`` 指向它（``store``）。capability
模式下本仓**不再写任何凭据副本、不再设 store helper**：

    bridge acp-remote dispatch → BRIDGE_CRED_*（七值，capability）
      → 本仓只透传（注入租约 kernel/serve 环境）+ 校验存在
      → git credential.helper = "!cred-git-helper"（lane 镜像自带）
      → 首次切换 / 租约回收时 scrub 既有 staged 副本与 helper 指针

默认关（``COLAB_LEASE_GITCRED_CAPABILITY`` 未设且 ``LeaseConfig`` 默认 False），
旧路径逐字节不变。开启后缺任一 ``BRIDGE_CRED_*`` 即 fail-closed：报错阻断，
**绝不回退**到 PAT/staged 文件。

安全边界：
* 本模块只在异常/审计里出现键名、路径与 token 指纹（sha256 前 12 位），
  绝不出现任何值（capability 或 PAT）。
* capability 模式不写 ``.git-credentials``/staged PAT；仅按需把控制面
  per-repo 短期 capability env 以 0600 写入租约 kernel 的私有 staging 目录，
  供 workspace_provision 按仓取票。
* scrub 只 ``stat``/``unlink``/``rmtree`` 与读 ``git config`` 的 helper 指针
  （那是命令/路径，不是凭据），不打开任何 ``.git-credentials`` 内容。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import threading
from collections.abc import Iterable, Mapping
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from colab_templates import _BRIDGE_CRED_SHIMS_TEMPLATE, _GIT_CRED_CAPABILITY_TEMPLATE

logger = logging.getLogger(__name__)

#: 模式开关（env 优先，config 次之，默认关）。
CAPABILITY_ENV = "COLAB_LEASE_GITCRED_CAPABILITY"
MODE_STAGED = "staged-pat"
MODE_CAPABILITY = "capability"

#: bridge cred-broker 契约的七个 lane 环境键（internal/credbroker 同源）。
CAPABILITY_KEYS = (
    "BRIDGE_CRED_URL",
    "BRIDGE_CRED_TOKEN",
    "BRIDGE_CRED_EXPIRES",
    "BRIDGE_CRED_MAX_EXPIRES",
    "BRIDGE_CRED_ID",
    "BRIDGE_CRED_LANE",
    "BRIDGE_CRED_LEASE",
)
#: 公开 cred-broker URL 的既有 canonical（docs/gitcred-envfile-20261214.md）。
#: 仅当现有 admin/env/lane.env 均无有效公开 URL 时告警回退，不是新增配置源。
DEFAULT_CRED_BROKER_URL = "https://code.stickland.top/v1/cred"
#: capability token 前缀：cbt_（git）/cbk_（AI）/cba_（API）。PAT（ghp_ 等）
#: 一律不匹配——这是“绝不回退静态凭据”的结构性保证。
CAPABILITY_TOKEN_RE = re.compile(r"^cb[tak]_[A-Za-z0-9_-]{8,}$")

#: 控制面 ``cred-lease watch`` 写出的 0600 lane env 文件。进程 env 缺任一
#: 七值时，``collect()`` 每次调用都重新读它（续租才能生效）。显式路径优先，
#: 否则按下面两个租约宿主家目录依次尝试。
LEASE_ENV_FILE_ENV = "BRIDGE_CRED_LEASE_ENV_FILE"
LEASE_ENV_DEFAULT_PATHS = (
    "/home/colab/.local/state/bridge/cred-broker/lane.env",
    "/home/collin/.local/state/bridge/cred-broker/lane.env",
)
#: lane.env 是 ``KEY=VALUE`` 行（cred-lease writeEnvFile）；只认这七个键，
#: 其它键（含任何 PAT/静态凭据字段）一律忽略。
LEASE_ENV_KEYS = frozenset(CAPABILITY_KEYS)
#: 租约 kernel 内的 capability staging 目录（仅当前租约 VM 可见，0700/0600）。
#: 控制面把 lane.env 与 per-repo lane-<repo>.env 写到这里并把
#: ``BRIDGE_CRED_LEASE_ENV_FILE`` 指向它；workspace_provision 据此按仓选票。
REPO_ENV_STAGE_DIR = "/tmp/.colab-lab/cred-broker"

#: lane 侧 git helper：只从 BRIDGE_CRED_TOKEN 读票，不落盘。
#: 与 colab_templates / workspace_provision 的 direct 形态同值：--direct 让
#: github 主机只走 pushInsteadOf（fetch 直连），不再把 fetch 导流到 broker。
CAPABILITY_HELPER = "!cred-git-helper --direct"
CAPABILITY_HELPER_PATH = "/usr/local/bin/cred-git-helper"
#: 租约上 git 实际会读的两个全局配置（bootstrap root=/root，lane 会话 /tmp）。
SESSION_HOMES = ("/root", "/tmp")

#: scrub 清单（路径常量，不读内容）。目录整棵删除，文件逐个 unlink。
SCRUB_DIRS = ("/work/gitcred-stage", "/work/credstage")
SCRUB_FILES = (
    "/root/.git-credentials",
    "/tmp/.git-credentials",
    "/root/.config/git/credentials",
    "/tmp/.config/git/credentials",
)
HELPER_CONFIGS = ("/root/.gitconfig", "/tmp/.gitconfig")
#: 旧链路会把这些 helper 值写进 /root、/tmp 的 .gitconfig（store 隐含
#: ~/.git-credentials）。scrub 只清这一类指针，别人的 helper 保留。
STALE_HELPER_VALUES = ("store",)
STALE_HELPER_PREFIXES = ("store --file=",)

#: 稳定错误码：admin 层原样返回给调用方（不回退 PAT）。
CAPABILITY_MISSING_CODE = "git_credentials_capability_missing"
CAPABILITY_INVALID_CODE = "git_credentials_capability_invalid"
CAPABILITY_RENEW_FAILED_CODE = "git_credentials_capability_renew_failed"

#: refresh/bootstrap 前 capability 新鲜度门限：临期/过期触发续期或重签。
RENEW_MARGIN_S = 300.0
#: 同一 capability 续期/重签失败后的退避窗口，避免全池同时 fail-closed 风暴。
RENEW_FAILURE_BACKOFF_S = 30.0
RENEW_SUBPROCESS_TIMEOUT_S = 45
#: 既有 bridge cred-lease 声明文件/开关（不新增配置源）。
LEASE_SPEC_ENVS = ("BRIDGE_CRED_DECLARATION_FILE", "BRIDGE_CRED_LEASE_SPEC")
LEASE_BOOTSTRAP_ENV = "BRIDGE_CRED_LEASE_BOOTSTRAP"
#: 租约宿主上 cred-broker admin socket 的既有默认候选（colab/collin 两个
#: HOME；live 容器 dispatch 未注入 BRIDGE_CRED_ADMIN_SOCKET 时自动发现）。
ADMIN_SOCKET_ENV = "BRIDGE_CRED_ADMIN_SOCKET"
ADMIN_SOCKET_DEFAULT_PATHS = (
    "/home/colab/.local/state/bridge/cred-broker/admin.sock",
    "/home/collin/.local/state/bridge/cred-broker/admin.sock",
)
#: 兼容别名：调用方/测试可按候选语义引用。
ADMIN_SOCKET_CANDIDATES = ADMIN_SOCKET_DEFAULT_PATHS
#: bridge CLI 既有安装路径候选（live 容器只有 /opt/bridge-bin/bridge）。
BRIDGE_BIN_CANDIDATES = (
    "/opt/bridge-bin/bridge",
    "/usr/local/bin/bridge",
)
#: cred-lease 声明文件默认候选（未设置环境变量时按宿主 HOME 查找）。
DECLARATION_SPEC_DEFAULT_PATHS = (
    "/home/colab/.config/bridge/cred-lease.json",
    "/home/collin/.config/bridge/cred-lease.json",
)
LEASE_SPEC_DEFAULT_PATHS = DECLARATION_SPEC_DEFAULT_PATHS

#: 脱敏任何已知/未知 token 形态（只留标记，绝不进入日志/异常）。
_TOKEN_VALUE_RE = re.compile(
    r"(?<![A-Za-z0-9])(?:"
    r"cb[tak]_[A-Za-z0-9_-]{4,}"
    r"|gh[pousr]_[A-Za-z0-9]{8,}"
    r"|github_pat_[A-Za-z0-9_]{8,}"
    r"|ya29\.[A-Za-z0-9._-]{4,}"
    r"|sk-[A-Za-z0-9_-]{4,}"
    r")"
)
_RENEW_BACKOFF_LOCK = threading.RLock()
_RENEW_BACKOFF: dict[str, tuple[float, str]] = {}


class CapabilityUnavailable(RuntimeError):
    """capability 缺失/非法：fail-closed，绝不回退 PAT。

    消息里只有键名与原因，绝不含任何值。
    """

    def __init__(self, message: str, error_code: str = CAPABILITY_MISSING_CODE) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.missing: tuple[str, ...] = ()


class CapabilityRenewFailed(CapabilityUnavailable):
    """capability 已过期/临期，且既有 renew/bootstrap 通路续期/重签失败。"""

    def __init__(self, message: str, *, reason: str = "") -> None:
        super().__init__(message, CAPABILITY_RENEW_FAILED_CODE)
        self.reason = reason or message


def enabled(cfg: Any = None, environ: Mapping[str, str] | None = None) -> bool:
    """capability 模式是否启用：env 显式设置优先，否则看 cfg 字段，默认 False。

    解析口径与 ``config.env_bool`` 一致（0/false/no/off/空 = 关）；非法配合
    ``LeaseConfig`` 默认 False 保持零回归。
    """
    env = os.environ if environ is None else environ
    raw = env.get(CAPABILITY_ENV)
    if raw is not None and str(raw).strip() != "":
        return str(raw).strip().lower() not in ("0", "false", "no", "off")
    return bool(getattr(cfg, "gitcred_capability", False))


def mode(cfg: Any = None, environ: Mapping[str, str] | None = None) -> str:
    return MODE_CAPABILITY if enabled(cfg, environ) else MODE_STAGED


def _valid_cred_url(raw: Any) -> str:
    """公开 broker URL 校验：http(s) + host + 禁止 userinfo；不打印原值。"""
    text = str(raw or "").strip()
    if not text or any(ch.isspace() for ch in text):
        return ""
    try:
        parsed = urlparse(text)
    except ValueError:
        return ""
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return ""
    if parsed.username or parsed.password:
        return ""
    return text


def resolve_cred_url(
    environ: Mapping[str, str] | None = None, *, url: str = ""
) -> str:
    """从现有 admin/env 或 lane.env 取公开 ``BRIDGE_CRED_URL``（绝不回传值日志）。

    优先级：显式调用值（已校验的 lane 配置）→ 进程/admin env →
    ``BRIDGE_CRED_LEASE_ENV_FILE``/默认 lane.env → 既有 canonical。缺失或非法
    时只记录告警（键名/host 来源，不打印原值），并回退官方 canonical。
    """
    env = os.environ if environ is None else environ
    explicit = _valid_cred_url(url)
    if explicit:
        return explicit
    from_env = _valid_cred_url(env.get("BRIDGE_CRED_URL"))
    if from_env:
        return from_env
    loaded, _errors = _read_lease_env(env)
    from_file = _valid_cred_url(loaded.get("BRIDGE_CRED_URL"))
    if from_file:
        return from_file
    logger.warning(
        "BRIDGE_CRED_URL 未从 env/lane.env 解析到有效公开 URL；回退既有 canonical=%s",
        DEFAULT_CRED_BROKER_URL,
    )
    return DEFAULT_CRED_BROKER_URL


def _parse_rfc3339(name: str, raw: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        raise CapabilityUnavailable(
            f"{name} 不是 RFC3339 时间（值已隐藏）", CAPABILITY_INVALID_CODE
        ) from None
    if parsed.tzinfo is None:
        raise CapabilityUnavailable(
            f"{name} 缺少时区（值已隐藏）", CAPABILITY_INVALID_CODE
        )
    return parsed


def validate(pairs: Mapping[str, str]) -> dict[str, str]:
    """校验七值齐全且形态合法；返回脱敏后的副本（只做 strip，不改值）。

    * URL 必须是 http(s)、有 host、且 URL 里不得夹带 userinfo（那是凭据）。
    * TOKEN 必须是 capability 前缀（cbt_/cbk_/cba_），PAT 前缀直接拒绝。
    * EXPIRES/MAX_EXPIRES 必须是带时区的 RFC3339，且 max >= expires。
    * ID/LANE/LEASE 非空（用于租约/lane 绑定核对）。
    报错只提键名，不打印值。
    """
    missing = [k for k in CAPABILITY_KEYS if not str(pairs.get(k) or "").strip()]
    if missing:
        exc = CapabilityUnavailable(
            "git 凭据 capability 缺失（按 capability-only 契约 fail-closed，"
            "不回退 PAT）：缺少 " + ", ".join(missing),
            CAPABILITY_MISSING_CODE,
        )
        exc.missing = tuple(missing)
        raise exc
    out = {k: str(pairs[k]).strip() for k in CAPABILITY_KEYS}

    parsed = urlparse(out["BRIDGE_CRED_URL"])
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise CapabilityUnavailable(
            "BRIDGE_CRED_URL 必须是带 host 的 http(s) URL（值已隐藏）",
            CAPABILITY_INVALID_CODE,
        )
    if parsed.username or parsed.password:
        raise CapabilityUnavailable(
            "BRIDGE_CRED_URL 里不允许出现 userinfo（凭据只走 BRIDGE_CRED_TOKEN）",
            CAPABILITY_INVALID_CODE,
        )
    if not CAPABILITY_TOKEN_RE.match(out["BRIDGE_CRED_TOKEN"]):
        raise CapabilityUnavailable(
            "BRIDGE_CRED_TOKEN 不是 capability token（需 cb[tak]_ 前缀；"
            "PAT 等静态凭据一律拒绝，值已隐藏）",
            CAPABILITY_INVALID_CODE,
        )
    expires = _parse_rfc3339("BRIDGE_CRED_EXPIRES", out["BRIDGE_CRED_EXPIRES"])
    max_expires = _parse_rfc3339(
        "BRIDGE_CRED_MAX_EXPIRES", out["BRIDGE_CRED_MAX_EXPIRES"]
    )
    if max_expires < expires:
        raise CapabilityUnavailable(
            "BRIDGE_CRED_MAX_EXPIRES 早于 BRIDGE_CRED_EXPIRES（值已隐藏）",
            CAPABILITY_INVALID_CODE,
        )
    return out


def _lease_env_candidates(env: Mapping[str, str]) -> tuple[Path, ...]:
    """解析 lane.env 候选路径：显式 ``BRIDGE_CRED_LEASE_ENV_FILE`` 优先。

    ``collect(environ=...)`` 的映射优先，其次才是本进程 ``os.environ``（测试
    可以直接传一个只含七值/路径的映射，不必污染全局环境）。
    """
    raw = env.get(LEASE_ENV_FILE_ENV)
    if raw is None and env is not os.environ:
        raw = os.environ.get(LEASE_ENV_FILE_ENV)
    if raw is not None and str(raw).strip():
        return (Path(str(raw).strip()).expanduser(),)
    return tuple(Path(path).expanduser() for path in LEASE_ENV_DEFAULT_PATHS)


def _parse_lease_env(text: str) -> dict[str, str]:
    """只解析 lane.env 里的七个 ``BRIDGE_CRED_*`` 键。

    兼容 cred-lease 的裸 ``KEY=VALUE``（生产格式）以及手写的 ``export
    KEY='VALUE'``/双引号；忽略注释、空行、未知键和空值。解析器不缓存、不打日志，
    调用方只在必要时把缺失键名写进错误。
    """
    out: dict[str, str] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, sep, value = line.partition("=")
        key = key.strip()
        if not sep or key not in LEASE_ENV_KEYS:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if value:
            out[key] = value
    return out


def _read_lease_env(env: Mapping[str, str]) -> tuple[dict[str, str], list[str]]:
    """fresh 读取候选 lane.env；返回 ``(pairs, errors)``，不做任何缓存。

    不打开/解析任何其它键，也不回退 PAT。错误只含路径与异常类型，绝不含值。
    """
    errors: list[str] = []
    for path in _lease_env_candidates(env):
        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            errors.append(f"{path}: 不存在")
            continue
        except (OSError, UnicodeError) as exc:
            errors.append(f"{path}: {type(exc).__name__}")
            continue
        return _parse_lease_env(text), errors
    return {}, errors


def _newer_capability_file(
    loaded: Mapping[str, str], process_pairs: Mapping[str, str]
) -> bool:
    """lane.env 七值完整且 EXPIRES 严格晚于进程 env 时才覆盖静态 dispatch env。

    进程 env 通常是 bridge dispatch 时注入的旧快照；控制面 cred-lease watch
    续期后会更新 lane.env。若只比较“进程 env 是否齐全”，旧快照会永远遮蔽
    续期结果。仅比较 EXPIRES，避免用陈旧/不完整文件覆盖更新的进程 env。
    """
    if not all(str(loaded.get(k) or "").strip() for k in CAPABILITY_KEYS):
        return False
    try:
        loaded_exp = _parse_rfc3339(
            "BRIDGE_CRED_EXPIRES", str(loaded.get("BRIDGE_CRED_EXPIRES") or "")
        )
        process_exp = _parse_rfc3339(
            "BRIDGE_CRED_EXPIRES", str(process_pairs.get("BRIDGE_CRED_EXPIRES") or "")
        )
    except CapabilityUnavailable:
        return False
    return loaded_exp > process_exp


def repo_env_filename(repo: str) -> str:
    """per-repo env 文件名（与 workspace_provision._repo_env_filename 同源）。"""
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", str(repo or "").strip())
    if not safe or safe in (".", ".."):
        return ""
    return "lane-%s.env" % safe


def collect_repo_envs(
    repos: Iterable[str],
    environ: Mapping[str, str] | None = None,
) -> dict[str, dict[str, str]]:
    """控制面侧收集 per-repo env 文件（lane-<repo>.env，与 lane.env 同目录）。

    现网 per-repo 文件只在控制面 cred-broker 目录；租约 kernel 看不到宿主
    家目录，所以由注入链路显式 stage 过去。缺失/不完整/非法文件直接跳过
    （该仓回落 generic capability，不新增 fail-closed）；日志只含仓名/路径/
    异常类型，绝不打印任何值。
    """
    env = os.environ if environ is None else environ
    out: dict[str, dict[str, str]] = {}
    for repo in repos:
        name = str(repo or "").strip()
        if not name:
            continue
        filename = repo_env_filename(name)
        if not filename:
            continue
        for base in _lease_env_candidates(env):
            candidate = base if base.name == filename else base.parent / filename
            try:
                text = candidate.read_text(encoding="utf-8")
            except FileNotFoundError:
                continue
            except (OSError, UnicodeError) as exc:
                logger.warning(
                    "gitcred_repo_env_unreadable repo=%s path=%s error=%s",
                    name,
                    candidate,
                    type(exc).__name__,
                )
                break
            try:
                out[name] = validate(_parse_lease_env(text))
            except CapabilityUnavailable as exc:
                logger.warning(
                    "gitcred_repo_env_invalid repo=%s path=%s code=%s",
                    name,
                    candidate,
                    getattr(exc, "code", "") or "invalid",
                )
            break
    return out


def _render_lease_env(pairs: Mapping[str, str]) -> str:
    """把校验后的七值渲染成 cred-lease 兼容的裸 KEY=VALUE 行。"""
    return "".join(
        f"{key}={pairs[key]}\n" for key in CAPABILITY_KEYS
    )


def collect(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    """取七值并校验；fresh 读 lane.env 补齐/接续控制面续期。

    * 进程 env 不全时：按显式 ``BRIDGE_CRED_LEASE_ENV_FILE`` → 默认租约宿主
      路径读取，进程 env 的非空值优先于文件；文件不存在/不可读则 fail-closed。
    * 进程 env 齐全时：仍 fresh 读 lane.env；只有当 lane.env 七值完整且 EXPIRES
      晚于进程 env 时才采用文件值（控制面 watch 续期覆盖静态 dispatch env），
      否则进程 env 优先。
    * 每次调用都重新读文件，不缓存；绝不回退 PAT。
    """
    env = os.environ if environ is None else environ
    pairs = {k: str(env.get(k) or "") for k in CAPABILITY_KEYS}
    missing = [k for k in CAPABILITY_KEYS if not pairs[k].strip()]
    loaded, errors = _read_lease_env(env)
    if missing:
        if not loaded and errors:
            exc = CapabilityUnavailable(
                "git 凭据 capability 缺失（按 capability-only 契约 fail-closed，"
                "不回退 PAT）：缺少 " + ", ".join(missing)
                + "；lane env 文件不可读：" + "; ".join(errors),
                CAPABILITY_MISSING_CODE,
            )
            exc.missing = tuple(missing)
            raise exc
        merged = dict(loaded)
        for key in CAPABILITY_KEYS:
            value = pairs[key].strip()
            if value:
                merged[key] = value
        pairs = merged
    elif loaded and _newer_capability_file(loaded, pairs):
        pairs = {k: str(loaded.get(k) or "") for k in CAPABILITY_KEYS}
    return validate({k: pairs.get(k, "") for k in CAPABILITY_KEYS})


def token_fingerprint(token: str) -> str:
    """审计用指纹：sha256 前 12 位，不可逆、不含明文。"""
    return hashlib.sha256(str(token).encode("utf-8")).hexdigest()[:12]


def audit_fields(pairs: Mapping[str, str]) -> dict[str, Any]:
    """脱敏审计字段：键名/长度/指纹/过期时间，绝不含任何 value。"""
    token = str(pairs.get("BRIDGE_CRED_TOKEN") or "")
    return {
        "mode": MODE_CAPABILITY,
        "keys": len(CAPABILITY_KEYS),
        "token_len": len(token),
        "token_fp": token_fingerprint(token) if token else "",
        "expires": str(pairs.get("BRIDGE_CRED_EXPIRES") or ""),
        "max_expires": str(pairs.get("BRIDGE_CRED_MAX_EXPIRES") or ""),
        "lane": str(pairs.get("BRIDGE_CRED_LANE") or ""),
        "lease": str(pairs.get("BRIDGE_CRED_LEASE") or ""),
        "cap_id": str(pairs.get("BRIDGE_CRED_ID") or ""),
        "url_host": urlparse(str(pairs.get("BRIDGE_CRED_URL") or "")).hostname or "",
    }


def injection_code(
    pairs: Mapping[str, str],
    *,
    homes: tuple[str, ...] = SESSION_HOMES,
    require_helper: bool = True,
    repo_envs: Mapping[str, Mapping[str, str]] | None = None,
    stage_dir: str = REPO_ENV_STAGE_DIR,
) -> str:
    """生成远端 execute_code：注入七值 → scrub → helper 指向 cred-git-helper。

    值经 repr(json) 嵌入，和旧链路把 PAT base64 嵌进 cell 是同一信任边界；
    区别是**不写 .git-credentials、不设 store helper**。若传入控制面收集的
    per-repo env，则把 lane.env/lane-<repo>.env 以 0600 写入租约 kernel 的
    staging 目录（``REPO_ENV_STAGE_DIR``），并设置 ``BRIDGE_CRED_LEASE_ENV_FILE``，
    供 workspace_provision 按仓选票。返回值/日志只含元数据。
    """
    payload = json.dumps(dict(pairs), sort_keys=True)
    head = (
        "import json, os, shutil, subprocess\n"
        "_GIT_CRED_PAIRS = json.loads(" + repr(payload) + ")\n"
        "os.environ.update(_GIT_CRED_PAIRS)\n"
        "del _GIT_CRED_PAIRS\n"
    )
    if repo_envs:
        files: dict[str, str] = {"lane.env": _render_lease_env(validate(pairs))}
        for repo, raw in sorted(repo_envs.items()):
            files[repo_env_filename(str(repo))] = _render_lease_env(validate(raw))
        files_payload = json.dumps(files, sort_keys=True)
        head += (
            "_GIT_CRED_STAGE_DIR = " + repr(str(stage_dir)) + "\n"
            "_GIT_CRED_STAGE_FILES = json.loads(" + repr(files_payload) + ")\n"
            "os.makedirs(_GIT_CRED_STAGE_DIR, mode=0o700, exist_ok=True)\n"
            "os.chmod(_GIT_CRED_STAGE_DIR, 0o700)\n"
            "for _gitcred_name, _gitcred_text in _GIT_CRED_STAGE_FILES.items():\n"
            "    _gitcred_path = os.path.join(_GIT_CRED_STAGE_DIR, "
            "os.path.basename(_gitcred_name))\n"
            "    _gitcred_tmp = _gitcred_path + '.tmp.%d' % os.getpid()\n"
            "    _gitcred_fd = os.open(_gitcred_tmp, "
            "os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)\n"
            "    with os.fdopen(_gitcred_fd, 'w', encoding='utf-8') as _gitcred_fh:\n"
            "        _gitcred_fh.write(_gitcred_text)\n"
            "    os.chmod(_gitcred_tmp, 0o600)\n"
            "    os.replace(_gitcred_tmp, _gitcred_path)\n"
            "os.environ['BRIDGE_CRED_LEASE_ENV_FILE'] = "
            "os.path.join(_GIT_CRED_STAGE_DIR, 'lane.env')\n"
            "del _gitcred_name, _gitcred_text, _gitcred_path, _gitcred_tmp, "
            "_gitcred_fd, _gitcred_fh\n"
            "del _GIT_CRED_STAGE_DIR, _GIT_CRED_STAGE_FILES\n"
        )
    return (
        head
        + _GIT_CRED_CAPABILITY_TEMPLATE
        + "_state = ensure_git_cred_capability(homes=" + repr(tuple(homes)) + ", "
        "require_helper=" + repr(bool(require_helper)) + ")\n"
        "print('__GITCRED_CAPABILITY__ ' + json.dumps(_state, sort_keys=True))\n"
    )


def scrub_code() -> str:
    """生成远端 execute_code：只删 staged 副本与 store helper 指针。

    不读任何凭据文件内容；返回值只含路径与 helper 动作。
    """
    return (
        "import json, os, shutil, subprocess\n"
        + _GIT_CRED_CAPABILITY_TEMPLATE
        + "_state = scrub_git_cred_staging()\n"
        "_repo_stage = " + repr(REPO_ENV_STAGE_DIR) + "\n"
        "if os.path.isdir(_repo_stage):\n"
        "    try:\n"
        "        shutil.rmtree(_repo_stage)\n"
        "        _state['repo_env_stage_removed'] = _repo_stage\n"
        "    except OSError:\n"
        "        _state['repo_env_stage_removed'] = ''\n"
        "print('__GITCRED_SCRUB__ ' + json.dumps(_state, sort_keys=True))\n"
    )
#: existing-lease cred refresh 远端脚本 marker（离线测试用同一常量识别）。
REFRESH_MARKER = "__CRED_REFRESH__"


def refresh_code(
    *,
    bridge_url: str = "",
    bridge_sha256: str = "",
    bridge_install_path: str = "/usr/local/bin/bridge",
    install_dir: str = "/usr/local/bin",
    expected_version: str = "",
    cred_url: str = "",
) -> str:
    """生成远端 existing-lease 刷新脚本：更新 bridge 二进制 → cred install → scrub。

    仅含公开 URL（bridge 下载 URL + 显式传给 cred install/doctor 的
    ``BRIDGE_CRED_URL``，取自现有 env/lane.env，缺失回退既有 canonical）、
    sha/路径/期望版本，绝不含 token/capability 等其余 BRIDGE_CRED_* 值。
    cred install/doctor 对 ``/root``、``/tmp`` 两个 HOME 逐一显式传
    ``BRIDGE_CRED_URL`` 执行；doctor 失败时返回脱敏截断（约 2KB）输出并报出
    失败 HOME。marker line 为 ``__CRED_REFRESH__ <json>``。缺省旧 bridge
    没有 ``cred`` 子命令时 ensure_bridge_cred_shims 会降级记录，不伪报安装成功。
    """
    resolved_cred_url = resolve_cred_url(url=cred_url)
    return (
        "import hashlib, json, os, shutil, subprocess, tempfile, urllib.request\n"
        f"BRIDGE_URL = {str(bridge_url or '')!r}\n"
        f"BRIDGE_SHA = {str(bridge_sha256 or '').strip().lower()!r}\n"
        f"BRIDGE_BIN = {str(bridge_install_path or '/usr/local/bin/bridge')!r}\n"
        f"INSTALL_DIR = {str(install_dir or '/usr/local/bin')!r}\n"
        f"EXPECTED_VERSION = {str(expected_version or '').strip()!r}\n"
        f"BRIDGE_CRED_URL = {resolved_cred_url!r}\n"
        "GIT_CRED_CAPABILITY = True\n"
        + _GIT_CRED_CAPABILITY_TEMPLATE
        + _BRIDGE_CRED_SHIMS_TEMPLATE
        + r"""

def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _ensure_bridge():
    want = str(BRIDGE_SHA or "").strip().lower()
    path = str(BRIDGE_BIN or "/usr/local/bin/bridge")
    if not want:
        return {"state": "unpinned", "path": path, "changed": False}
    try:
        if os.path.isfile(path) and _sha256_file(path) == want:
            return {"state": "cached", "path": path, "changed": False}
    except OSError:
        pass
    if not BRIDGE_URL:
        return {"state": "failed", "reason": "missing-bridge-url", "path": path, "changed": False}
    tmp = ""
    try:
        fd, tmp = tempfile.mkstemp(prefix="bridge-refresh-", dir="/tmp")
        with os.fdopen(fd, "wb") as out:
            with urllib.request.urlopen(str(BRIDGE_URL), timeout=120) as resp:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
        if _sha256_file(tmp) != want:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return {"state": "failed", "reason": "sha-mismatch", "path": path, "changed": False}
        os.chmod(tmp, 0o755)
        parent = os.path.dirname(path) or "/"
        os.makedirs(parent, exist_ok=True)
        os.replace(tmp, path)
        tmp = ""
        return {"state": "updated", "path": path, "changed": True}
    except Exception as exc:
        return {"state": "failed", "reason": type(exc).__name__, "path": path, "changed": False}
    finally:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass


def _bridge_version():
    try:
        r = subprocess.run(
            [str(BRIDGE_BIN), "--version"], capture_output=True, text=True, timeout=15
        )
        out = (r.stdout or "").strip()
        line = out.splitlines()[0].strip() if out else ""
        if line.startswith("bridge "):
            return line.split(None, 1)[1].strip()
        return line
    except Exception:
        return ""


_report = {"ok": False, "marker": "__CRED_REFRESH__"}
_report["bridge"] = _ensure_bridge()
_report["scrub"] = scrub_git_cred_staging()
if _report["bridge"].get("state") == "failed":
    _report["reason"] = "bridge_update_failed"
else:
    try:
        _shims = ensure_bridge_cred_shims(
            bridge_bin=str(BRIDGE_BIN),
            install_dir=str(INSTALL_DIR),
            capability=True,
            cred_url=str(BRIDGE_CRED_URL),
        )
    except Exception as exc:
        _shims = {"install": {"state": "degraded", "reason": type(exc).__name__}}
    if isinstance(_shims, dict):
        _report["install"] = _shims.get("install")
        _report["readiness"] = _shims.get("readiness")
        _report["doctor"] = _shims.get("doctor")
    _report["bridge_version"] = _bridge_version()
    _report["helper_found"] = bridge_cred_helper_available()
    _report["lease_found"] = str(
        shutil.which("cred-lease")
        or ("/usr/local/bin/cred-lease" if os.path.isfile("/usr/local/bin/cred-lease") else "")
    )
    _reason = ""
    _install = _report.get("install") if isinstance(_report.get("install"), dict) else {}
    _doctor = _report.get("doctor") if isinstance(_report.get("doctor"), dict) else {}
    _failed_homes = []
    for _part in (_install, _doctor):
        for _home in _part.get("failed_homes") or []:
            if _home not in _failed_homes:
                _failed_homes.append(_home)
    if _failed_homes:
        _report["failed_homes"] = _failed_homes
    if _report["bridge"].get("state") == "failed":
        _reason = "bridge_update_failed"
    elif _install.get("state") != "installed":
        _reason = "cred_install_" + str(_install.get("reason") or _install.get("state") or "failed")
    elif _doctor and not _doctor.get("ok"):
        _reason = "cred_doctor_failed"
    elif not _report["helper_found"]:
        _reason = "cred_helper_missing"
    elif not _report["lease_found"]:
        _reason = "cred_lease_missing"
    elif EXPECTED_VERSION and _report["bridge_version"] != EXPECTED_VERSION:
        _reason = "bridge_version_mismatch:%s->%s" % (
            _report["bridge_version"] or "missing",
            EXPECTED_VERSION,
        )
    _report["reason"] = _reason
    _report["ok"] = not _reason
print("__CRED_REFRESH__ " + json.dumps(_report, sort_keys=True, default=str), flush=True)
"""
    )




def _expiry_datetime(pairs: Mapping[str, str]) -> datetime:
    return _parse_rfc3339(
        "BRIDGE_CRED_EXPIRES", str(pairs.get("BRIDGE_CRED_EXPIRES") or "")
    )


def _coerce_now(now: datetime | float | int | None = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if isinstance(now, datetime):
        parsed = now
    elif isinstance(now, (int, float)):
        parsed = datetime.fromtimestamp(float(now), tz=timezone.utc)
    else:
        return datetime.now(timezone.utc)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def freshness(
    pairs: Mapping[str, str],
    *,
    now: datetime | float | int | None = None,
    margin_s: float = RENEW_MARGIN_S,
) -> str:
    """返回 ``fresh`` / ``near_expiry`` / ``expired``（非法时间按 expired 处理）。"""
    try:
        expires = _expiry_datetime(pairs).astimezone(timezone.utc)
    except CapabilityUnavailable:
        return "expired"
    current = _coerce_now(now)
    if current >= expires:
        return "expired"
    margin = timedelta(seconds=max(0.0, float(margin_s)))
    if expires - current <= margin:
        return "near_expiry"
    return "fresh"


def _redact_text(text: Any, secrets: tuple[str, ...] | list[str] = ()) -> str:
    out = str(text or "")
    for secret in sorted(
        {str(s) for s in secrets if s and len(str(s)) >= 4},
        key=len,
        reverse=True,
    ):
        out = out.replace(secret, "[REDACTED]")
    out = _TOKEN_VALUE_RE.sub("[REDACTED]", out)
    return out[:400]


def _renew_backoff_key(env: Mapping[str, str], pairs: Mapping[str, str]) -> str:
    for key in ("BRIDGE_CRED_ID", "BRIDGE_CRED_LEASE", "BRIDGE_CRED_LANE"):
        value = str(pairs.get(key) or env.get(key) or "").strip()
        if value:
            return f"{key}:{value}"
    return "default"


def reset_renew_backoff() -> None:
    """测试辅助：清空续期失败退避表。"""
    with _RENEW_BACKOFF_LOCK:
        _RENEW_BACKOFF.clear()


def _resolve_bridge_bin(bridge_bin: str = "") -> str:
    candidate = str(bridge_bin or "").strip()
    if candidate and os.path.isfile(candidate):
        return candidate
    # live 容器实际只带 /opt/bridge-bin/bridge；优先于 which（宿主
    # /usr/local/bin/bridge 可能不存在或为旧版本）。配置显式给了不存在的
    # 旧路径时继续回退，不直接报 CLI missing。
    for path in BRIDGE_BIN_CANDIDATES:
        if path and os.path.isfile(path):
            return path
    found = shutil.which("bridge")
    if found:
        return found
    if candidate:
        return candidate
    for path in BRIDGE_BIN_CANDIDATES:
        if path:
            return path
    return "bridge"


def _resolve_admin_socket(env: Mapping[str, str]) -> str:
    """解析 cred-broker admin socket：显式 env 优先，再试默认候选路径。

    只返回实际存在的路径（socket 节点不是普通文件，用 ``exists`` 判断）；
    都没有时返回空串，argv 不追加 ``-socket``。日志/错误只允许出现路径。
    """
    candidates: list[str] = []
    raw = str(env.get(ADMIN_SOCKET_ENV) or "").strip()
    if raw:
        candidates.append(str(Path(raw).expanduser()))
    for path in ADMIN_SOCKET_DEFAULT_PATHS:
        if path and path not in candidates:
            candidates.append(str(path))
    for path in candidates:
        try:
            if os.path.exists(path):
                return path
        except OSError:
            continue
    return ""


def _bridge_child_env(
    env: Mapping[str, str], pairs: Mapping[str, str]
) -> dict[str, str]:
    """子进程环境：继承父 env，透传映射，七值以当前 pairs 为准（token 不进 argv）。"""
    child = dict(os.environ)
    for key, value in env.items():
        if isinstance(key, str) and isinstance(value, str):
            child[key] = value
    for key in CAPABILITY_KEYS:
        value = str(pairs.get(key) or "").strip()
        if value:
            child[key] = value
    # 既有 bridge CLI 默认关闭 lease 子命令；若调用方未显式关闭则启用。
    if LEASE_BOOTSTRAP_ENV not in child:
        child[LEASE_BOOTSTRAP_ENV] = "1"
    socket_path = _resolve_admin_socket(env)
    if socket_path and not str(child.get(ADMIN_SOCKET_ENV) or "").strip():
        child[ADMIN_SOCKET_ENV] = socket_path
    return child


def _run_bridge_cli(
    argv: list[str],
    *,
    env: Mapping[str, str],
    timeout: int = RENEW_SUBPROCESS_TIMEOUT_S,
) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            argv,
            env=dict(env),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError:
        raise CapabilityRenewFailed(
            f"bridge CLI 不存在：{argv[0]}", reason="bridge_cli_missing"
        ) from None
    except subprocess.TimeoutExpired:
        raise CapabilityRenewFailed(
            f"bridge CLI 超时（{timeout}s）：{argv[1:4]}",
            reason="bridge_cli_timeout",
        ) from None
    except OSError as exc:
        raise CapabilityRenewFailed(
            f"bridge CLI 执行失败：{type(exc).__name__}",
            reason=f"bridge_cli_oserror:{type(exc).__name__}",
        ) from None
    return int(proc.returncode), proc.stdout or "", proc.stderr or ""


def _parse_renew_json(stdout: str) -> dict[str, Any] | None:
    for raw_line in reversed(str(stdout or "").splitlines()):
        line = raw_line.strip()
        if not line.startswith("{"):
            continue
        try:
            data = json.loads(line)
        except (ValueError, TypeError):
            continue
        if isinstance(data, dict) and (
            "expires_at" in data or "expires" in data or "max_expires_at" in data
        ):
            return data
    # 兼容既有 bridge 的人类可读行（如 renew_count=.. expires_at=..）。
    expires_match = re.search(r"expires_at=([0-9TZ:+\-.]+)", str(stdout or ""))
    if expires_match:
        data: dict[str, Any] = {"expires_at": expires_match.group(1)}
        max_match = re.search(
            r"max_expires_at=([0-9TZ:+\-.]+)", str(stdout or "")
        )
        if max_match:
            data["max_expires_at"] = max_match.group(1)
        return data
    return None


def _parse_rfc3339_failure(exc: BaseException) -> CapabilityRenewFailed:
    return CapabilityRenewFailed(str(exc), reason=str(exc))


def _renew_via_cli(
    bridge: str,
    env: Mapping[str, str],
    pairs: Mapping[str, str],
) -> dict[str, str]:
    lease = str(pairs.get("BRIDGE_CRED_LEASE") or "").strip()
    lane = str(pairs.get("BRIDGE_CRED_LANE") or "").strip()
    if not lease or not lane:
        raise CapabilityRenewFailed(
            "renew 缺少 BRIDGE_CRED_LEASE/BRIDGE_CRED_LANE",
            reason="renew_binding_missing",
        )
    argv = [
        bridge,
        "cred",
        "lease",
        "renew",
        "-lease",
        lease,
        "-lane",
        lane,
    ]
    socket_path = _resolve_admin_socket(env)
    if socket_path:
        argv += ["-socket", socket_path]
    rc, stdout, stderr = _run_bridge_cli(argv, env=env)
    redacted = _redact_text(
        stderr or stdout or "renew failed",
        (str(pairs.get("BRIDGE_CRED_TOKEN") or ""),),
    )
    if rc != 0:
        raise CapabilityRenewFailed(
            f"renew rc={rc}: {redacted}", reason=f"renew_failed_rc={rc}"
        )
    data = _parse_renew_json(stdout)
    if data is None:
        raise CapabilityRenewFailed(
            "renew stdout 缺少 expires_at JSON", reason="renew_missing_expires"
        )
    expires = str(data.get("expires_at") or data.get("expires") or "").strip()
    if not expires:
        raise CapabilityRenewFailed(
            "renew 响应缺少 expires_at", reason="renew_missing_expires"
        )
    updated = dict(pairs)
    updated["BRIDGE_CRED_EXPIRES"] = expires
    max_expires = str(
        data.get("max_expires_at") or data.get("max_expires") or ""
    ).strip()
    if max_expires:
        updated["BRIDGE_CRED_MAX_EXPIRES"] = max_expires
    cap_id = str(
        data.get("capability_id") or data.get("id") or ""
    ).strip()
    if cap_id:
        updated["BRIDGE_CRED_ID"] = cap_id
    token = str(data.get("token") or "").strip()
    if token:
        updated["BRIDGE_CRED_TOKEN"] = token
    url = str(data.get("url") or "").strip()
    if url:
        updated["BRIDGE_CRED_URL"] = url
    try:
        return validate(updated)
    except CapabilityUnavailable as exc:
        raise _parse_rfc3339_failure(exc) from None


def _declaration_spec(env: Mapping[str, str]) -> tuple[Path | None, str]:
    for key in LEASE_SPEC_ENVS:
        raw = str(env.get(key) or "").strip()
        if not raw:
            continue
        path = Path(raw).expanduser()
        if path.is_file():
            return path, ""
        return None, f"declaration_file_missing ({key}: {path.name})"
    # live 容器未注入 spec 环境变量：按 colab/collin 既有 HOME 默认路径查找。
    for raw in DECLARATION_SPEC_DEFAULT_PATHS:
        path = Path(str(raw)).expanduser()
        if path.is_file():
            return path, ""
    return None, "declaration_file_missing"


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


def _bootstrap_via_cli(
    bridge: str,
    env: Mapping[str, str],
    pairs: Mapping[str, str],
) -> dict[str, str]:
    spec_path, spec_error = _declaration_spec(env)
    if spec_path is None:
        raise CapabilityRenewFailed(
            f"bootstrap: {spec_error}", reason=f"bootstrap_{spec_error}"
        )
    cred_url = resolve_cred_url(
        env, url=str(pairs.get("BRIDGE_CRED_URL") or "")
    )
    argv = [
        bridge,
        "cred",
        "lease",
        "bootstrap",
        "-spec",
        str(spec_path),
        "-broker-url",
        cred_url,
    ]
    socket_path = _resolve_admin_socket(env)
    if socket_path:
        argv += ["-socket", socket_path]
    argv.append("-print-env")
    rc, stdout, stderr = _run_bridge_cli(argv, env=env)
    redacted = _redact_text(
        stderr or stdout or "bootstrap failed",
        (str(pairs.get("BRIDGE_CRED_TOKEN") or ""),),
    )
    if rc != 0:
        raise CapabilityRenewFailed(
            f"bootstrap rc={rc}: {redacted}",
            reason=f"bootstrap_failed_rc={rc}",
        )
    new_pairs = _parse_print_env(stdout)
    missing = [
        k
        for k in CAPABILITY_KEYS
        if not str(new_pairs.get(k) or "").strip()
    ]
    if missing:
        raise CapabilityRenewFailed(
            "bootstrap print-env 缺少 " + ", ".join(missing),
            reason="bootstrap_missing_keys",
        )
    try:
        return validate(new_pairs)
    except CapabilityUnavailable as exc:
        raise _parse_rfc3339_failure(exc) from None


def _renew_failure_message(
    state: str,
    pairs: Mapping[str, str],
    details: list[str],
) -> str:
    detail = _redact_text("; ".join(details))
    expires = str(pairs.get("BRIDGE_CRED_EXPIRES") or "")
    return (
        f"git 凭据 capability {state}（expires={expires}），"
        "既有 renew/重签失败，需要控制面轮换/新租约并更新 lane.env："
        + (detail or "unknown")
    )


def ensure_fresh(
    environ: Mapping[str, str] | None = None,
    *,
    bridge_bin: str = "",
    now: datetime | float | int | None = None,
    margin_s: float = RENEW_MARGIN_S,
    backoff_s: float = RENEW_FAILURE_BACKOFF_S,
) -> dict[str, Any]:
    """refresh/bootstrap 前的 capability 新鲜度门：过期/临期先续期或重签七值。

    * fresh：不调用任何 bridge CLI；若 lane.env 比进程 env 更新则采用并更新
      进程 env（``action="lane_env"``）。
    * near_expiry / expired：复用既有 ``bridge cred lease renew``；失败时若
      存在既有 declaration spec 则回退 ``bridge cred lease bootstrap`` 重新
      签发七值；仍失败或退避窗口内则抛 ``CapabilityRenewFailed``（明确脱敏
      reason，不静默 drain 全池）。
    * 成功：返回新七值并更新 ``os.environ``（生产进程 env），供后续注入与
      doctor 使用；token 只经 env 传给子进程，绝不进入 argv/日志。
    """
    env = os.environ if environ is None else environ
    process_pairs = {k: str(env.get(k) or "") for k in CAPABILITY_KEYS}
    pairs = collect(env)
    lane_env_changed = pairs != process_pairs
    current = _coerce_now(now)
    state = freshness(pairs, now=current, margin_s=margin_s)
    result: dict[str, Any] = {
        "pairs": pairs,
        "action": "lane_env" if lane_env_changed else "none",
        "renewed": False,
        "updated": lane_env_changed,
        "state": state,
        "expires": pairs.get("BRIDGE_CRED_EXPIRES", ""),
    }
    if state == "fresh":
        if lane_env_changed and (env is os.environ or environ is None):
            os.environ.update(pairs)
        return result

    key = _renew_backoff_key(env, pairs)
    secrets = tuple(
        str(v)
        for k, v in pairs.items()
        if k != "BRIDGE_CRED_URL" and str(v or "")
    )
    with _RENEW_BACKOFF_LOCK:
        entry = _RENEW_BACKOFF.get(key)
        if entry and current.timestamp() < entry[0]:
            retry_in = max(1, int(round(entry[0] - current.timestamp())))
            reason = entry[1]
            msg = (
                f"git 凭据 capability {state}，续期/重签退避中"
                f"（retry_in={retry_in}s）：{_redact_text(reason, secrets)}"
            )
            raise CapabilityRenewFailed(msg, reason=msg)

    bridge = _resolve_bridge_bin(bridge_bin)
    child_env = _bridge_child_env(env, pairs)
    details: list[str] = []
    new_pairs: dict[str, str] | None = None
    action = ""
    try:
        renewed = _renew_via_cli(bridge, child_env, pairs)
        renewed_state = freshness(renewed, now=current, margin_s=margin_s)
        if renewed_state != "fresh":
            raise CapabilityRenewFailed(
                f"renew 后仍 {renewed_state}（expires="
                f"{renewed.get('BRIDGE_CRED_EXPIRES', '')}）",
                reason=f"renew_not_fresh_{renewed_state}",
            )
        new_pairs = renewed
        action = "renew"
    except CapabilityUnavailable as exc:
        details.append(_redact_text(str(exc), secrets))

    if new_pairs is None:
        try:
            bootstrapped = _bootstrap_via_cli(bridge, child_env, pairs)
            boot_state = freshness(bootstrapped, now=current, margin_s=margin_s)
            if boot_state != "fresh":
                raise CapabilityRenewFailed(
                    f"bootstrap 后仍 {boot_state}（expires="
                    f"{bootstrapped.get('BRIDGE_CRED_EXPIRES', '')}）",
                    reason=f"bootstrap_not_fresh_{boot_state}",
                )
            new_pairs = bootstrapped
            action = "bootstrap"
        except CapabilityUnavailable as exc:
            details.append(_redact_text(str(exc), secrets))

    if new_pairs is None:
        reason = _redact_text(
            _renew_failure_message(state, pairs, details), secrets
        )
        with _RENEW_BACKOFF_LOCK:
            _RENEW_BACKOFF[key] = (
                current.timestamp() + max(0.0, float(backoff_s)),
                reason,
            )
        raise CapabilityRenewFailed(reason, reason=reason)

    validated = validate(new_pairs)
    with _RENEW_BACKOFF_LOCK:
        _RENEW_BACKOFF.pop(key, None)
    target = os.environ if environ is None else environ
    if target is os.environ or isinstance(target, dict):
        try:
            target.update(validated)
        except Exception:  # noqa: BLE001 — 映射不可写不影响返回
            pass
    result.update(
        {
            "pairs": validated,
            "action": action,
            "renewed": True,
            "updated": True,
            "state": "fresh",
            "expires": validated.get("BRIDGE_CRED_EXPIRES", ""),
        }
    )
    return result


def log_audit(event: str, fields: Mapping[str, Any]) -> None:
    """写一条 capability 审计日志（无明文值）。"""
    safe = {k: v for k, v in fields.items() if k not in ("BRIDGE_CRED_TOKEN", "token")}
    logger.info("%s %s", event, json.dumps(safe, sort_keys=True, default=str))
