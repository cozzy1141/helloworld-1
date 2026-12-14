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
* scrub 只 ``stat``/``unlink``/``rmtree`` 与读 ``git config`` 的 helper 指针
  （那是命令/路径，不是凭据），不打开任何 ``.git-credentials`` 内容。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
from collections.abc import Mapping
from datetime import datetime
from typing import Any
from urllib.parse import urlparse

from colab_templates import _GIT_CRED_CAPABILITY_TEMPLATE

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
#: capability token 前缀：cbt_（git）/cbk_（AI）/cba_（API）。PAT（ghp_ 等）
#: 一律不匹配——这是“绝不回退静态凭据”的结构性保证。
CAPABILITY_TOKEN_RE = re.compile(r"^cb[tak]_[A-Za-z0-9_-]{8,}$")

#: lane 侧 git helper：只从 BRIDGE_CRED_TOKEN 读票，不落盘。
CAPABILITY_HELPER = "!cred-git-helper"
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


class CapabilityUnavailable(RuntimeError):
    """capability 缺失/非法：fail-closed，绝不回退 PAT。

    消息里只有键名与原因，绝不含任何值。
    """

    def __init__(self, message: str, error_code: str = CAPABILITY_MISSING_CODE) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.missing: tuple[str, ...] = ()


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


def collect(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    """从环境取七值并校验；缺失/非法抛 ``CapabilityUnavailable``。"""
    env = os.environ if environ is None else environ
    return validate({k: env.get(k, "") for k in CAPABILITY_KEYS})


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
) -> str:
    """生成远端 execute_code：注入七值 → scrub → helper 指向 cred-git-helper。

    值经 repr(json) 嵌入，和旧链路把 PAT base64 嵌进 cell 是同一信任边界；
    区别是**不落任何凭据文件、不设 store helper**。返回值/日志只含元数据。
    """
    payload = json.dumps(dict(pairs), sort_keys=True)
    return (
        "import json, os, shutil, subprocess\n"
        "_GIT_CRED_PAIRS = json.loads(" + repr(payload) + ")\n"
        "os.environ.update(_GIT_CRED_PAIRS)\n"
        "del _GIT_CRED_PAIRS\n"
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
        "print('__GITCRED_SCRUB__ ' + json.dumps(_state, sort_keys=True))\n"
    )


def log_audit(event: str, fields: Mapping[str, Any]) -> None:
    """写一条 capability 审计日志（无明文值）。"""
    safe = {k: v for k, v in fields.items() if k not in ("BRIDGE_CRED_TOKEN", "token")}
    logger.info("%s %s", event, json.dumps(safe, sort_keys=True, default=str))
