#!/usr/bin/env python3
"""凭证库的异地备份 / 恢复：本地 vault.json 仍是唯一真源，Drive 只存密文副本。

设计取向和 `cred.py` 一致 —— 小、可审计、失败关闭：

* **只备份 vault.json**：`master.key`、`.rotate.bak`、`.pre-restore` 一律拒绝上传。
  上传前还会做结构校验，防止把明文 `token.json` 误当成仓库传上去。
* **快照后上传**：先把 vault 读成内存字节并校验 sha256，再写到 0600 临时文件交给
  rclone。这样上传内容与记录的哈希一致，不会被并发写入换掉。
* **先传后验**：默认把远端文件再下载回来比对 sha256；不一致就报错，不更新状态。
* **历史版本**：覆盖前先把远端旧文件复制到 `history/<UTC 时间>/`，不依赖
  `--backup-dir`（它属于 rclone 的 sync 选项，copyto 是否支持因版本而异）。
* **rclone 只走 argv**：不经过 shell；子进程环境里剔除 `COLAB_LAB_PASS`；
  `rclone.conf` 含 Drive token，权限宽于 0600 直接拒绝。
* **恢复默认不覆盖**：默认写到 `vault.json.restored`；`--in-place` 才会替换，
  并先留一份 `vault.json.pre-restore`（0600），且逐条解密验证通过才动手。

用法::

    # 一次性配置（示例，Drive 只是 rclone 的其中一种后端）
    rclone config create gdrive drive scope=drive.file
    rclone config create colab-lab-backup crypt remote=gdrive:colab-lab-backup

    python3 harness/vault_backup.py backup
    python3 harness/vault_backup.py backup --dry-run
    python3 harness/vault_backup.py status
    python3 harness/vault_backup.py restore --to /tmp/vault.restored.json
    python3 harness/vault_backup.py restore --in-place --force

远端默认 `colab-lab-backup:vault`，可用 `--remote` 或 `COLAB_LAB_BACKUP_REMOTE` 覆盖。
`vault.json` 本身已是 AES-256-GCM；再套 rclone crypt 的作用是隐藏文件名并加一层
（crypt 口令必须离线另存，不能和密文放同一个 Drive）。
"""

from __future__ import annotations

import argparse
import configparser
import errno
import hashlib
import json
import logging
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import config  # noqa: E402
import disk_guard  # noqa: E402
from cred import PASS_ENV, VERSION, Vault, VaultError  # noqa: E402

logger = logging.getLogger("colab_lab.vault_backup")

DEFAULT_REMOTE = config.DEFAULT_BACKUP_REMOTE
STATE_VERSION = 1
#: 凭证库应该很小；超过这个尺寸多半是拿错文件了。
MAX_VAULT_BYTES = 16 * 1024 * 1024
RCLONE_TIMEOUT_S = 180.0

#: Mirror/Drive fail-open contract (r3): one classifier, bounded retry, degrade.
TRANSIENT = "transient"
PERMANENT = "permanent"
MIRROR_MAX_RETRIES = 2
MIRROR_RETRY_BASE_S = 0.25
MIRROR_RETRY_MAX_S = 1.0
MIRROR_BACKOFF_BASE_S = 60.0
MIRROR_BACKOFF_CAP_S = 3600.0

_SECRET_RE = re.compile(r"(ya\d+\.[A-Za-z0-9_\-]{10})[A-Za-z0-9_\-]{6,}")
_TRANSIENT_ERRNOS = frozenset(
    {
        errno.ENOSPC,
        errno.EDQUOT,
        errno.EIO,
        errno.ETIMEDOUT,
        errno.ECONNRESET,
        errno.ECONNREFUSED,
        errno.EHOSTUNREACH,
        errno.ENETUNREACH,
        errno.EAGAIN,
        errno.EBUSY,
    }
)
_PERMANENT_ERRNOS = frozenset(
    {errno.ENOENT, errno.EACCES, errno.EPERM, errno.EISDIR, errno.ENOTDIR, errno.EINVAL}
)
_TRANSIENT_HINTS = (
    "timeout",
    "timed out",
    "temporar",
    "connection reset",
    "connection refused",
    "network",
    "rate limit",
    "too many requests",
    "429",
    "500",
    "502",
    "503",
    "504",
    "unavailable",
    "try again",
    "eof",
    "broken pipe",
)
_PERMANENT_HINTS = (
    "401",
    "403",
    "unauthorized",
    "forbidden",
    "permission denied",
    "invalid_grant",
    "token expired",
    "invalid credentials",
    "revoked",
    "not found",
    "404",
    "不存在",
    "拒绝",
    "权限过宽",
    "不是 colab-lab",
    "不是普通文件",
    "异常大",
    "校验失败",
    "找不到",
)

#: Drive 凭证统一到 vault 后用的条目前缀；rclone.conf 是纯生成物。
#: 单账号时代是 `drive/oauth`；多账号后每账号一条 `drive/oauth/<slug>`。
DRIVE_OAUTH_ENTRY = "drive/oauth"
DRIVE_CRYPT_ENTRY = "drive/crypt"
DRIVE_ACCOUNT_PREFIX = "drive/oauth/"
#: 记录主账号 slug 的小条目（非秘密）。缺省时回退到 cozzy1147 / 字典序第一个。
DRIVE_PRIMARY_ENTRY = "drive/primary"
#: 老单账号时代的账号 slug，迁移时兜底沿用，保证 cozzy1147 凭证不丢。
LEGACY_DEFAULT_SLUG = "cozzy1147"
DRIVE_SECTION = "gdrive"
CRYPT_SECTION = "colab-lab-backup"
CRYPT_REMOTE = "gdrive:colab-lab-backup"
DEFAULT_DRIVE_SCOPE = "drive.file"
#: rclone 官方安装的 OAuth client。rclone 在 client_id/client_secret 都留空时会
#: 自动用它；不要在配置或 vault 里复制内置 client_secret。注意 rclone 官方已宣布
#: 共享 client_id 在 2026 年内退役——本实现只是过渡，长期应注册自己的 GCP 项目
#: 与 Microsoft 应用登记，并通过环境变量注入自己的 client 信息。
RCLONE_OFFICIAL_CLIENT_ID = "202264815644.apps.googleusercontent.com"
SUSPENDED_GCP_PROJECT_ID = "329602659191"
#: OneDrive 也交给 rclone 自己的 onedrive 后端（Microsoft Graph），vault 只存 token。
ONEDRIVE_SECTION = "onedrive"
ONEDRIVE_CRYPT_SECTION = "colab-lab-backup-onedrive"
ONEDRIVE_ACCOUNT_PREFIX = "onedrive/oauth/"
ONEDRIVE_PRIMARY_ENTRY = "onedrive/primary"
ONEDRIVE_DEFAULT_SCOPE = "Files.ReadWrite,Files.ReadWrite.AppFolder,offline_access"
ONEDRIVE_REMOTE = "onedrive:colab-lab-backup"
ONEDRIVE_DATA_REMOTE = "onedrive:colab-lab-data"
ONEDRIVE_BACKUP_REMOTE = f"{ONEDRIVE_CRYPT_SECTION}:vault"
#: OneDrive 免费版 5 GiB；M365 版 1 TB，以 rclone about 的 total 为准。
ONEDRIVE_FREE_LIMIT_BYTES = 5 * 1024**3
#: 备份目标（非秘密）落 vault，切换后 drive_scheduler 用这里指定的远端。
BACKUP_TARGET_ENTRY = "backup/target"
#: 未切换目标时沿用现有配置（COLAB_LAB_DATA_REMOTE / COLAB_LAB_BACKUP_REMOTE）。
DEFAULT_DATA_REMOTE = config.DEFAULT_DATA_REMOTE
DEFAULT_QUOTA_REMOTE = "gdrive:"
#: 迁移时要一并备份成 .bak 的明文 crypt 密码文件（相对 COLAB_LAB_CONFIG）。
CRYPT_PASSWORD_FILES = ("crypt-password.txt", "crypt-password2.txt")

Runner = Callable[..., subprocess.CompletedProcess]


class BackupError(Exception):
    """rclone 失败、远端不一致、文件不是凭证库，都抛这个。"""

    permanent: bool | None = None

    def __init__(self, message: str = "", *, permanent: bool | None = None) -> None:
        super().__init__(message)
        self.permanent = permanent


class MirrorTransientError(BackupError):
    """Mirror/Drive 瞬时不可达（超时/网络/5xx/429）。"""

    def __init__(self, message: str = "") -> None:
        super().__init__(message, permanent=False)


class MirrorPermanentError(BackupError):
    """Mirror/Drive 永久拒绝（401/403/远端格式坏）。"""

    def __init__(self, message: str = "") -> None:
        super().__init__(message, permanent=True)


def scrub_secrets(text: str) -> str:
    """日志/状态里不出现明文 token（沿用既有 _scrub 规则）。"""
    return _SECRET_RE.sub(r"\1…", text or "")


def classify_backup_error(exc: BaseException) -> str:
    """唯一错误分类点：transient / permanent。"""
    if isinstance(exc, MirrorPermanentError):
        return PERMANENT
    if isinstance(exc, MirrorTransientError):
        return TRANSIENT
    if isinstance(exc, BackupError):
        if exc.permanent is True:
            return PERMANENT
        if exc.permanent is False:
            return TRANSIENT
        text = str(exc).lower()
        if any(hint in text for hint in _PERMANENT_HINTS):
            return PERMANENT
        if any(hint in text for hint in _TRANSIENT_HINTS):
            return TRANSIENT
        return TRANSIENT
    if isinstance(
        exc,
        (VaultError, json.JSONDecodeError, UnicodeDecodeError, ValueError, TypeError, KeyError),
    ):
        return PERMANENT
    if isinstance(exc, subprocess.TimeoutExpired):
        return TRANSIENT
    if isinstance(exc, OSError):
        if exc.errno in _PERMANENT_ERRNOS:
            return PERMANENT
        return TRANSIENT
    return PERMANENT


def _mirror_backoff_seconds(consecutive_failures: int) -> float:
    """Bounded exponential backoff for degraded mirror state (cap 3600s)."""
    if consecutive_failures <= 0:
        return 0.0
    exponent = min(consecutive_failures - 1, 20)
    return min(MIRROR_BACKOFF_BASE_S * (2**exponent), MIRROR_BACKOFF_CAP_S)


# ── 路径 ────────────────────────────────────────────────────────────────────


def _config_dir() -> Path:
    return config.config_dir()


def _state_dir() -> Path:
    return config.state_dir()


def default_vault_path() -> Path:
    return _config_dir() / "vault.json"


def default_key_path() -> Path:
    return _config_dir() / "master.key"


def default_state_path() -> Path:
    return _state_dir() / "vault-backup.json"


def _split_remote(remote: str) -> tuple[str, str]:
    if ":" not in remote:
        raise BackupError(f"remote 必须是 rclone 形式 name:path：{remote!r}")
    name, path = remote.split(":", 1)
    name = name.strip()
    if not name:
        raise BackupError(f"remote 缺少名字：{remote!r}")
    if name.startswith("-") or remote.startswith("-"):
        raise BackupError(f"remote 不能以 - 开头（会被 rclone 当成参数）：{remote!r}")
    path = path.strip().strip("/")
    if path:
        for seg in path.split("/"):
            if seg in ("", ".", ".."):
                raise BackupError(f"remote 路径不允许空段 / . / ..：{remote!r}")
    return name, path


def _join_remote(name: str, path: str) -> str:
    return f"{name}:{path}" if path else f"{name}:"


def remote_paths(remote: str) -> tuple[str, str, str]:
    """返回 (远端文件, 远端目录, 历史目录)。

    `name:dir` → 文件是 `name:dir/vault.json`；以 `.json` 结尾则视为完整文件路径。
    """
    name, path = _split_remote(remote)
    if path.endswith(".json"):
        parent = posixpath.dirname(path)
        remote_file = _join_remote(name, path)
        remote_dir = _join_remote(name, parent)
        history = _join_remote(name, posixpath.join(parent, "history") if parent else "history")
    else:
        remote_file = _join_remote(
            name, posixpath.join(path, "vault.json") if path else "vault.json"
        )
        remote_dir = _join_remote(name, path)
        history = _join_remote(name, posixpath.join(path, "history") if path else "history")
    return remote_file, remote_dir, history


# ── 校验 ────────────────────────────────────────────────────────────────────


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _parse_vault_bytes(data: bytes) -> dict[str, Any]:
    """确认这是 colab-lab 的加密仓库，而不是明文 token.json 或别的 JSON。"""
    try:
        doc = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise BackupError("文件不是 UTF-8 JSON，拒绝上传/恢复") from exc
    if not isinstance(doc, dict):
        raise BackupError("文件顶层不是对象，拒绝上传/恢复")
    if doc.get("version") != VERSION:
        raise BackupError(f"不是 colab-lab 凭证库：version={doc.get('version')!r}")
    if not isinstance(doc.get("kdf"), dict) or not isinstance(doc.get("entries"), dict):
        raise BackupError("不是 colab-lab 凭证库：缺少 kdf/entries，拒绝上传/恢复")
    for name, entry in doc["entries"].items():
        if not isinstance(entry, dict) or "nonce" not in entry or "ct" not in entry:
            raise BackupError(f"条目 {name} 不是加密条目（缺 nonce/ct），拒绝上传/恢复")
    return doc


def _reject_key_like(path: Path) -> None:
    name = path.name.lower()
    if (
        name == "master.key"
        or name.endswith(".key")
        or ".rotate.bak" in name
        or name.endswith(".pre-restore")
    ):
        raise BackupError(f"拒绝把密钥/回滚文件当仓库备份：{path}（只允许 vault.json）")


def default_rclone_config() -> Path:
    """rclone 默认配置路径（显式 --config / RCLONE_CONFIG 优先）。"""
    raw = os.environ.get("RCLONE_CONFIG")
    if raw:
        return Path(raw).expanduser()
    xdg = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    return xdg / "rclone" / "rclone.conf"


def _check_config(config: str | None) -> None:
    """rclone.conf 里有 Drive 的 refresh_token，权限必须收紧。"""
    if config:
        candidate: str | None = config
    else:
        default = default_rclone_config()
        candidate = str(default) if default.exists() else None
    if not candidate:
        return
    path = Path(candidate).expanduser()
    if not path.exists():
        raise BackupError(f"rclone 配置文件不存在：{path}")
    if not path.is_file():
        raise BackupError(f"rclone 配置不是普通文件：{path}")
    mode = path.stat().st_mode & 0o777
    if mode & 0o077:
        raise BackupError(
            f"rclone 配置权限过宽：{path} 是 {oct(mode)}，应为 0600。" f"修：chmod 600 {path}"
        )


def _write_file_0600(path: Path, data: bytes) -> None:
    """原子写 0600，但**不 chmod 父目录** —— 恢复目标可能在 /tmp 等共享目录。

    `cred._write_secure` 会把父目录收紧到 0700，适合自己的配置目录；这里不能
    复用它，否则 `restore --to /tmp/x.json` 会把 /tmp 改成 0700。
    """
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.tmp-", dir=str(path.parent))
    tmp = Path(name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


# ── rclone ──────────────────────────────────────────────────────────────────


class Rclone:
    """只拼 argv、不经过 shell 的 rclone 包装；runner 可注入以便测试。"""

    def __init__(
        self,
        binary: str = "rclone",
        *,
        config: str | None = None,
        timeout: float = RCLONE_TIMEOUT_S,
        runner: Runner | None = None,
        check_binary: bool = True,
    ) -> None:
        self.binary = binary
        self.config = str(Path(config).expanduser()) if config else None
        self.timeout = timeout
        self._runner = runner
        if runner is None and check_binary and shutil.which(binary) is None:
            raise BackupError(f"找不到 rclone：{binary}。先安装 rclone，或用 --rclone 指定路径。")

    def env(self) -> dict[str, str]:
        env = os.environ.copy()
        # 子进程不需要仓库口令；不要把口令扩散给 rclone。
        env.pop(PASS_ENV, None)
        return env

    def argv(self, *args: str) -> list[str]:
        argv = [self.binary, "--ask-password=false"]
        if self.config:
            argv += ["--config", self.config]
        argv += [
            "--log-level",
            "ERROR",
            "--retries",
            "3",
            "--low-level-retries",
            "5",
            "--timeout",
            "60s",
            "--contimeout",
            "10s",
        ]
        argv += list(args)
        return argv

    def run(self, *args: str, timeout: float | None = None) -> subprocess.CompletedProcess:
        argv = self.argv(*args)
        runner = self._runner or subprocess.run
        try:
            cp = runner(
                argv,
                env=self.env(),
                capture_output=True,
                text=True,
                timeout=timeout or self.timeout,
            )
        except FileNotFoundError as exc:  # pragma: no cover — 正常构造时已检查
            raise BackupError(f"找不到 rclone：{self.binary}", permanent=True) from exc
        except subprocess.TimeoutExpired as exc:
            raise MirrorTransientError(
                f"rclone 超时（>{timeout or self.timeout:.0f}s）：{args[0]}"
            ) from exc
        if cp.returncode != 0:
            detail = ((cp.stderr or "") + (cp.stdout or "")).strip()[:500]
            low = detail.lower()
            permanent = cp.returncode in (401, 403) or any(
                hint in low
                for hint in (
                    "401",
                    "403",
                    "unauthorized",
                    "forbidden",
                    "invalid_grant",
                    "token expired",
                    "invalid credentials",
                    "revoked",
                )
            )
            message = f"rclone {args[0]} 失败（rc={cp.returncode}）：{detail}"
            if permanent:
                raise MirrorPermanentError(message)
            raise MirrorTransientError(message)
        return cp

    def copyto(self, src: str, dst: str, *, timeout: float | None = None) -> None:
        self.run("copyto", src, dst, timeout=timeout)

    def stat(self, remote: str) -> dict[str, Any]:
        cp = self.run("lsjson", "--stat", remote)
        try:
            value = json.loads(cp.stdout or "{}")
        except json.JSONDecodeError as exc:
            raise BackupError(f"rclone lsjson 返回的不是 JSON：{(cp.stdout or '')[:200]}") from exc
        if not isinstance(value, dict):
            raise BackupError("rclone lsjson 返回的不是文件对象（remote 是否指向目录？）")
        return value

    def download(self, remote: str, dest: Path, *, timeout: float | None = None) -> None:
        # 先 stat 挡超大对象：copyto 不接受 --max-size 这类 filter 旗标，
        # rclone v1.60 会报 "can't limit to single files when using filters"。
        # （调用处的 _check_size 在下载后再验一次，这里是下载前的第一道关。）
        info = self.stat(remote)
        size = info.get("Size")
        if isinstance(size, int) and size > MAX_VAULT_BYTES:
            raise BackupError(f"远端对象异常大（{size} 字节 > {MAX_VAULT_BYTES}），拒绝处理")
        self.run("copyto", remote, str(dest), timeout=timeout)


# ── 状态文件 ────────────────────────────────────────────────────────────────


def _read_state(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text())
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


#: 每个状态路径一个 ResilientStateWriter，降级期间内存态可跨调用保留/恢复补写。
_STATE_WRITERS: dict[str, tuple[disk_guard.ResilientStateWriter, Any, Any, Any]] = {}


def _get_state_writer(
    path: Path,
    *,
    sleep: Callable[[float], None] | None = None,
    now: Callable[[], float] | None = None,
    monotonic: Callable[[], float] | None = None,
) -> disk_guard.ResilientStateWriter:
    key = str(path.expanduser())
    callbacks = (sleep, now, monotonic)
    entry = _STATE_WRITERS.get(key)
    if entry is None or entry[1:] != callbacks:
        writer = disk_guard.ResilientStateWriter(
            path,
            label="vault_backup_state",
            sleep=sleep or time.sleep,
            now=now or time.time,
            monotonic=monotonic or time.monotonic,
        )
        entry = (writer, *callbacks)
        _STATE_WRITERS[key] = entry
    return entry[0]


def _write_state(
    path: Path,
    value: dict[str, Any],
    *,
    sleep: Callable[[float], None] | None = None,
    now: Callable[[], float] | None = None,
    monotonic: Callable[[], float] | None = None,
) -> bool:
    """原子写状态；ENOSPC/EDQUOT 等 OSError 退避后降级为内存态，绝不外抛。"""
    writer = _get_state_writer(path, sleep=sleep, now=now, monotonic=monotonic)
    try:
        ok = writer.write(value)
    except Exception as exc:  # noqa: BLE001 — 状态写失败绝不外抛
        logger.warning(
            "vault_backup_state_degraded path=%s label=%s error=%s",
            path,
            writer.label,
            scrub_secrets(f"{type(exc).__name__}: {exc}")[:200],
        )
        return False
    if not ok:
        logger.warning("vault_backup_state_degraded path=%s label=%s", path, writer.label)
    return ok


# ── 备份 ────────────────────────────────────────────────────────────────────


def _check_size(path: Path) -> None:
    size = path.stat().st_size
    if size > MAX_VAULT_BYTES:
        raise BackupError(f"远端对象异常大（{size} 字节 > {MAX_VAULT_BYTES}），拒绝处理")


def _download_sha(rc: Rclone, remote_file: str) -> str:
    """把远端文件下载到临时位置并算 sha256；远端不存在时抛 BackupError。"""
    fd, name = tempfile.mkstemp(prefix="colab-lab-remote-", suffix=".json")
    os.close(fd)
    tmp = Path(name)
    try:
        os.chmod(tmp, 0o600)
        rc.download(remote_file, tmp)
        _check_size(tmp)
        return _sha256(tmp.read_bytes())
    finally:
        tmp.unlink(missing_ok=True)


def _archive_current(rc: Rclone, remote_file: str, history_dir: str) -> str | None:
    """覆盖前把远端旧版本复制到 history/<stamp>/；没有旧版本返回 None。

    不依赖 rclone 的 `--backup-dir`（它属于 sync 选项，copyto 是否支持因版本而异）。
    先 stat 再下载 + 上传；旧版本不存在是正常情况（第一次备份）。
    """
    try:
        rc.stat(remote_file)
    except BackupError:
        return None  # 第一次备份，或远端暂不可读；主上传失败会在后面报错
    fd, name = tempfile.mkstemp(prefix="colab-lab-prev-", suffix=".json")
    os.close(fd)
    tmp = Path(name)
    try:
        os.chmod(tmp, 0o600)
        rc.download(remote_file, tmp)
        _check_size(tmp)
        tail = remote_file.rsplit("/", 1)[-1] or "vault.json"
        dest = f"{history_dir}{tail}" if history_dir.endswith(":") else f"{history_dir}/{tail}"
        rc.copyto(str(tmp), dest)
        return dest
    finally:
        tmp.unlink(missing_ok=True)


def _degrade_backup(
    *,
    state_path: Path,
    state: dict[str, Any],
    plain: dict[str, Any],
    remote: str,
    error: BaseException,
    error_class: str,
    attempts: int,
    history_file: str | None,
    history_error: str | None,
    sleep: Callable[[float], None] | None,
) -> dict[str, Any]:
    """Mirror 失败降级：写可见 degraded 状态并返回结构化结果，不抛给补台循环。"""
    now = time.time()
    failures = int(state.get("consecutive_failures") or 0) + 1
    permanent = error_class == PERMANENT
    backoff = 0.0 if permanent else _mirror_backoff_seconds(failures)
    error_text = scrub_secrets(f"{type(error).__name__}: {error}")[:300]
    degraded_state = dict(state)
    degraded_state.update(
        {
            "version": STATE_VERSION,
            "remote": remote,
            "remote_file": plain["remote_file"],
            "result": "degraded",
            "status": "degraded",
            "degraded": True,
            "fail_open": True,
            "error_class": error_class,
            "last_error": error_text,
            "consecutive_failures": failures,
            "next_retry_at": (now + backoff) if not permanent else 0,
            "alert": permanent,
            "degraded_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
            "last_attempt_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
        }
    )
    _write_state(state_path, degraded_state, sleep=sleep)
    return {
        **plain,
        "status": "degraded",
        "reason": "mirror degraded",
        "degraded": True,
        "fail_open": True,
        "error_class": error_class,
        "error": error_text,
        "attempts": attempts,
        "consecutive_failures": failures,
        "next_retry_at": degraded_state["next_retry_at"],
        "alert": permanent,
        "verified": False,
        "history_file": history_file,
        "history_error": history_error,
    }


def backup(
    vault_path: str | Path | None = None,
    *,
    remote: str = DEFAULT_REMOTE,
    rclone: str = "rclone",
    config: str | None = None,
    state_file: str | Path | None = None,
    force: bool = False,
    verify: bool = True,
    dry_run: bool = False,
    runner: Runner | None = None,
    timeout: float = RCLONE_TIMEOUT_S,
    sleep: Callable[[float], None] | None = None,
    max_retries: int = MIRROR_MAX_RETRIES,
    retry_base_s: float = MIRROR_RETRY_BASE_S,
    retry_max_s: float = MIRROR_RETRY_MAX_S,
) -> dict[str, Any]:
    """把 vault.json 的密文快照备份到远端。

    返回 `{"status": "uploaded"|"unchanged"|"dry-run"|"degraded", ...}`。
    默认 `force=False`：本地哈希与上次成功上传一致且远端仍一致时跳过。
    Mirror/Drive 不可达时按 transient/permanent 分类退避/降级，返回
    `degraded=true` 的结构化结果，不阻塞补台循环。
    """
    sleep_fn = sleep or time.sleep
    source = Path(vault_path or default_vault_path()).expanduser().resolve()
    if not source.exists():
        raise BackupError(f"仓库不存在：{source}（先跑 cred.py init）")
    if not source.is_file():
        raise BackupError(f"仓库不是普通文件：{source}")
    _reject_key_like(source)
    size = source.stat().st_size
    if size > MAX_VAULT_BYTES:
        raise BackupError(f"仓库异常大（{size} 字节 > {MAX_VAULT_BYTES}），拒绝上传")

    data = source.read_bytes()  # os.replace 是原子的；这里拿到的是完整快照
    _parse_vault_bytes(data)
    digest = _sha256(data)
    remote_file, _remote_dir, history_root = remote_paths(remote)
    state_path = Path(state_file or default_state_path()).expanduser()
    state = _read_state(state_path)

    # rclone.conf 现在是纯生成物：缺失时从 vault 现物化一份（仅默认路径，
    # 显式 --config 时由调用方负责）。物化失败不阻断备份——没有 Drive 条目的
    # 老部署照样能备份，只是 rclone 仍用其它已有配置。
    if config is None:
        try:
            ensure_rclone_config(vault_path=source)
        except (BackupError, VaultError, OSError):
            pass

    _check_config(config)
    rc = Rclone(rclone, config=config, timeout=timeout, runner=runner, check_binary=not dry_run)
    stamp = (
        time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + f"-{time.time_ns() % 1_000_000_000:09d}"
    )
    history_dir = (
        f"{history_root}{stamp}" if history_root.endswith(":") else f"{history_root}/{stamp}"
    )
    plain = {
        "vault": str(source),
        "remote_file": remote_file,
        "size": size,
        "sha256": digest,
        "history_dir": history_dir,
    }

    if dry_run:
        tail = remote_file.rsplit("/", 1)[-1] or "vault.json"
        return {
            **plain,
            "status": "dry-run",
            "reason": "dry-run",
            "argv": rc.argv("copyto", str(source), remote_file),
            "history_argv": rc.argv("copyto", "<previous remote>", f"{history_dir}/{tail}"),
        }

    if force:
        reason = "force"
    elif state.get("sha256") == digest and state.get("remote_file") == remote_file:
        # 状态文件说传过；再确认远端还在且内容一致（远端可能被删/被换）。
        try:
            if _download_sha(rc, remote_file) == digest:
                was_degraded = bool(state.get("degraded") or state.get("consecutive_failures"))
                if was_degraded:
                    _write_state(
                        state_path,
                        {
                            "version": STATE_VERSION,
                            "remote": remote,
                            "remote_file": remote_file,
                            "sha256": digest,
                            "size": size,
                            "uploaded_at": state.get("uploaded_at")
                            or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "result": "unchanged",
                            "status": "unchanged",
                            "degraded": False,
                            "fail_open": True,
                            "error_class": "",
                            "last_error": "",
                            "consecutive_failures": 0,
                            "next_retry_at": 0,
                            "alert": False,
                            "degraded_at": "",
                            "recovered_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        },
                        sleep=sleep_fn,
                    )
                return {
                    **plain,
                    "status": "unchanged",
                    "reason": "state+remote match",
                    "degraded": False,
                    "fail_open": True,
                    "recovered": was_degraded,
                }
        except BackupError:
            reason = "remote missing or unreadable"
        else:
            reason = "remote differs from local"
    else:
        reason = "local changed or never backed up"

    history_file = None
    history_error = None
    try:
        history_file = _archive_current(rc, remote_file, history_dir)
    except BackupError as exc:
        # 历史版本失败不阻止本次备份，但要在结果里可见。
        history_error = scrub_secrets(str(exc))[:300]

    fd, name = tempfile.mkstemp(prefix="colab-lab-snapshot-", suffix=".json")
    os.close(fd)
    snapshot = Path(name)
    backoff = disk_guard.ExponentialBackoff(
        sleep=sleep_fn,
        base_s=retry_base_s,
        max_s=retry_max_s,
        max_retries=max_retries,
    )
    attempts = 0
    try:
        os.chmod(snapshot, 0o600)
        while True:
            attempts += 1
            try:
                snapshot.write_bytes(data)
                rc.copyto(str(snapshot), remote_file)
                if verify:
                    remote_digest = _download_sha(rc, remote_file)
                    if remote_digest != digest:
                        raise BackupError(
                            "上传后校验失败：远端 sha256 与本地不一致"
                            f"（local={digest[:16]} remote={remote_digest[:16]}）。未更新状态。"
                        )
                break
            except Exception as exc:  # noqa: BLE001 — 统一分类后决定重试/降级
                # 上传后校验不一致属于本地/远端完整性错误，保持 fail-closed。
                if isinstance(exc, BackupError) and "校验失败" in str(exc):
                    raise
                error_class = classify_backup_error(exc)
                if error_class == PERMANENT:
                    return _degrade_backup(
                        state_path=state_path,
                        state=state,
                        plain=plain,
                        remote=remote,
                        error=exc,
                        error_class=error_class,
                        attempts=attempts,
                        history_file=history_file,
                        history_error=history_error,
                        sleep=sleep_fn,
                    )
                delay = backoff.next_delay()
                if delay is None:
                    return _degrade_backup(
                        state_path=state_path,
                        state=state,
                        plain=plain,
                        remote=remote,
                        error=exc,
                        error_class=error_class,
                        attempts=attempts,
                        history_file=history_file,
                        history_error=history_error,
                        sleep=sleep_fn,
                    )
                logger.warning(
                    "vault_backup_mirror_retry attempt=%d error_class=%s delay=%.3f error=%s",
                    attempts,
                    error_class,
                    delay,
                    scrub_secrets(str(exc))[:200],
                )
                backoff.wait(delay)
    finally:
        snapshot.unlink(missing_ok=True)

    _write_state(
        state_path,
        {
            "version": STATE_VERSION,
            "remote": remote,
            "remote_file": remote_file,
            "sha256": digest,
            "size": size,
            "uploaded_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "result": "uploaded",
            "status": "uploaded",
            "degraded": False,
            "fail_open": True,
            "error_class": "",
            "last_error": "",
            "consecutive_failures": 0,
            "next_retry_at": 0,
            "alert": False,
        },
        sleep=sleep_fn,
    )
    return {
        **plain,
        "status": "uploaded",
        "reason": reason,
        "verified": bool(verify),
        "history_file": history_file,
        "history_error": history_error,
    }


# ── 恢复 ────────────────────────────────────────────────────────────────────


def _validate_and_decrypt(path: Path, key_path: Path) -> int:
    """逐条解密验证；任何一条失败都抛 VaultError。返回条目数。"""
    vault = Vault(path=path, key_path=key_path)
    names = vault.names()
    for name in names:
        vault.get(name)
    return len(names)


def restore(
    *,
    remote: str = DEFAULT_REMOTE,
    vault_path: str | Path | None = None,
    key_path: str | Path | None = None,
    to: str | Path | None = None,
    in_place: bool = False,
    force: bool = False,
    decrypt_check: bool = True,
    dry_run: bool = False,
    rclone: str = "rclone",
    config: str | None = None,
    runner: Runner | None = None,
    timeout: float = RCLONE_TIMEOUT_S,
) -> dict[str, Any]:
    """从远端拉回 vault.json，验证后写到目标路径。

    * 默认目标：`<vault>.restored`（不覆盖线上仓库）。
    * `--in-place`：替换线上仓库，先留 `<vault>.pre-restore`。
    * 目标已存在时必须 `force=True`。
    """
    live = Path(vault_path or default_vault_path()).expanduser().resolve()
    key = Path(key_path or default_key_path()).expanduser().resolve()
    if in_place and to:
        raise BackupError("--to 与 --in-place 只能二选一")
    target = (
        live
        if in_place
        else Path(to).expanduser().resolve() if to else live.with_name(live.name + ".restored")
    )
    if target.exists() and not force:
        raise BackupError(f"目标已存在：{target}（确认要覆盖请加 --force）")

    remote_file, _remote_dir, _history = remote_paths(remote)
    _check_config(config)
    rc = Rclone(rclone, config=config, timeout=timeout, runner=runner, check_binary=not dry_run)
    if dry_run:
        return {
            "status": "dry-run",
            "remote_file": remote_file,
            "target": str(target),
            "in_place": in_place,
            "argv": rc.argv("copyto", remote_file, "<tmp>/vault.json"),
        }

    tmpdir = Path(tempfile.mkdtemp(prefix="colab-lab-restore-"))
    os.chmod(tmpdir, 0o700)
    try:
        downloaded = tmpdir / "vault.json"
        rc.download(remote_file, downloaded)
        _check_size(downloaded)
        data = downloaded.read_bytes()
        doc = _parse_vault_bytes(data)
        entries = len(doc["entries"])
        validated = 0
        if decrypt_check:
            validated = _validate_and_decrypt(downloaded, key)

        if in_place:
            # 和 cred.py 用同一把文件锁；admin_app 正在写时会等它结束。
            with Vault(path=live, key_path=key)._file_lock():
                if live.exists():
                    _write_file_0600(live.with_name(live.name + ".pre-restore"), live.read_bytes())
                _write_file_0600(live, data)
        else:
            _write_file_0600(target, data)
        return {
            "status": "restored",
            "remote_file": remote_file,
            "target": str(target),
            "entries": entries,
            "validated": validated,
            "in_place": in_place,
            "sha256": _sha256(data),
        }
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


# ── 状态 ────────────────────────────────────────────────────────────────────


def status(
    *,
    remote: str = DEFAULT_REMOTE,
    vault_path: str | Path | None = None,
    config: str | None = None,
    state_file: str | Path | None = None,
    rclone: str = "rclone",
    runner: Runner | None = None,
    timeout: float = RCLONE_TIMEOUT_S,
) -> dict[str, Any]:
    """本地/远端/上次备份状态；只读。"""
    local = Path(vault_path or default_vault_path()).expanduser().resolve()
    state_path = Path(state_file or default_state_path()).expanduser()
    remote_file, _remote_dir, _history = remote_paths(remote)
    _check_config(config)
    rc = Rclone(rclone, config=config, timeout=timeout, runner=runner)

    result: dict[str, Any] = {
        "remote": remote,
        "remote_file": remote_file,
        "state_file": str(state_path),
        "local": None,
        "remote_stat": None,
        "state": _read_state(state_path),
    }
    if local.exists():
        _check_size(local)
        data = local.read_bytes()
        result["local"] = {
            "path": str(local),
            "size": len(data),
            "sha256": _sha256(data),
            "mtime": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(local.stat().st_mtime)),
        }
    try:
        stat = rc.stat(remote_file)
        result["remote_stat"] = {"size": stat.get("Size"), "modtime": stat.get("ModTime")}
    except BackupError as exc:
        result["remote_stat"] = {"error": str(exc)}

    state = result["state"]
    result["degraded"] = bool(isinstance(state, dict) and state.get("degraded"))
    result["in_sync"] = bool(
        result["local"]
        and isinstance(state, dict)
        and not result["degraded"]
        and state.get("sha256") == result["local"]["sha256"]
        and state.get("remote_file") == remote_file
        and "error" not in (result.get("remote_stat") or {})
    )
    return result


# ── Drive 凭证物化 / 迁移 ────────────────────────────────────────────────────
#
# 唯一事实来源是 vault：`drive/oauth` + `drive/crypt`。rclone.conf 只是从 vault
# 生成的产物（0600），随时可删。物化与迁移都不把任何 secret 打到 stdout/日志。

_ABOUT_UNITS = {
    "B": 1,
    "Bytes": 1,
    "KiB": 1024,
    "MiB": 1024**2,
    "GiB": 1024**3,
    "TiB": 1024**4,
    "PiB": 1024**5,
}

_ABOUT_KEYS = {
    "total": "total",
    "used": "used",
    "free": "free",
    "trashed": "trashed",
    "other": "other",
}


def _parse_size(value: str) -> int | None:
    parts = value.strip().split()
    if not parts:
        return None
    try:
        number = float(parts[0])
    except ValueError:
        return None
    unit = parts[1] if len(parts) > 1 else "B"
    factor = _ABOUT_UNITS.get(unit)
    if factor is None:
        return None
    return int(number * factor)


def parse_about(text: str) -> dict[str, int]:
    """把 `rclone about` 的人类输出解析成字节数（只识别常见键）。"""
    out: dict[str, int] = {}
    for line in (text or "").splitlines():
        if ":" not in line:
            continue
        key, raw = line.split(":", 1)
        canon = _ABOUT_KEYS.get(key.strip().lower())
        if not canon:
            continue
        size = _parse_size(raw)
        if size is not None:
            out[canon] = size
    return out


def drive_slugify(value: str) -> str:
    """把任意标识清洗成段名/条目名可用的 slug（小写，仅 [a-z0-9._-]）。"""
    text = re.sub(r"[^a-z0-9._-]+", "-", (value or "").strip().lower()).strip("-._")
    return text[:40]


def drive_slug_from_email(email: str) -> str:
    """邮箱取 local 部分清洗成 slug；没有 @ 时就地清洗。"""
    value = (email or "").strip()
    local = value.split("@", 1)[0] if "@" in value else value
    return drive_slugify(local)


def drive_account_slugs(vault: Vault) -> list[str]:
    """vault 里现存的账号 slug（不含遗留的单账号 drive/oauth）。"""
    return sorted(
        name[len(DRIVE_ACCOUNT_PREFIX) :]
        for name in vault.names()
        if name.startswith(DRIVE_ACCOUNT_PREFIX)
    )


def resolve_primary_slug(vault: Vault, slugs: list[str] | None = None) -> str:
    """主账号 slug：显式 drive/primary 优先，其次遗留的 cozzy1147，最后字典序首个。"""
    if slugs is not None:
        slugs = sorted(slugs)
    else:
        slugs = drive_account_slugs(vault)
    if not slugs:
        return ""
    if DRIVE_PRIMARY_ENTRY in vault.names():
        try:
            chosen = str(vault.get(DRIVE_PRIMARY_ENTRY).get("slug") or "")
        except VaultError:
            chosen = ""
        if chosen in slugs:
            return chosen
    if LEGACY_DEFAULT_SLUG in slugs:
        return LEGACY_DEFAULT_SLUG
    return slugs[0]


def _is_suspended_client_id(client_id: str) -> bool:
    return SUSPENDED_GCP_PROJECT_ID in str(client_id or "")


def strip_suspended_drive_clients(vault: Vault) -> list[str]:
    """把已被谷歌停用的 GCP 项目 client 从 vault 条目里抹掉（幂等）。

    只改 client_id/client_secret 两个字段，token/crypt/加密结构一律不动。
    返回被清理的条目名，便于审计（不含任何 secret）。
    """
    cleaned: list[str] = []
    for name in sorted(vault.names()):
        if name != DRIVE_OAUTH_ENTRY and not name.startswith(DRIVE_ACCOUNT_PREFIX):
            continue
        payload = vault.get(name)
        if not isinstance(payload, dict):
            continue
        if not _is_suspended_client_id(str(payload.get("client_id") or "")):
            continue
        payload.pop("client_id", None)
        payload.pop("client_secret", None)
        vault.put(name, payload, vault.meta(name))
        cleaned.append(name)
    return cleaned


def _drive_section(oauth: dict[str, Any], section: str) -> list[str]:
    token = {
        "access_token": oauth.get("access_token", ""),
        "token_type": oauth.get("token_type") or "Bearer",
        "refresh_token": oauth.get("refresh_token", ""),
        "expiry": oauth.get("expiry", ""),
    }
    lines = [
        f"[{section}]",
        "type = drive",
        f"scope = {oauth.get('scope') or DEFAULT_DRIVE_SCOPE}",
        f"token = {json.dumps(token, separators=(',', ':'), ensure_ascii=False)}",
    ]
    client_id = str(oauth.get("client_id") or "")
    client_secret = str(oauth.get("client_secret") or "")
    # 只有用户显式提供的自有 client 才写进 conf；官方 client 留空由 rclone 内置，
    # 被封项目的 client 永远不再出现。官方 client_secret 绝不写仓库。
    if (
        client_id
        and client_secret
        and client_id != RCLONE_OFFICIAL_CLIENT_ID
        and not _is_suspended_client_id(client_id)
    ):
        lines += [f"client_id = {client_id}", f"client_secret = {client_secret}"]
    return lines


def _onedrive_section(oauth: dict[str, Any], section: str) -> list[str]:
    """rclone onedrive 段：token 来自 vault，client 留空走 rclone 内置 OAuth。"""
    token = {
        "access_token": oauth.get("access_token", ""),
        "token_type": oauth.get("token_type") or "Bearer",
        "refresh_token": oauth.get("refresh_token", ""),
        "expiry": oauth.get("expiry", ""),
    }
    return [
        f"[{section}]",
        "type = onedrive",
        f"scope = {oauth.get('scope') or ONEDRIVE_DEFAULT_SCOPE}",
        f"drive_type = {oauth.get('drive_type') or 'personal'}",
        f"token = {json.dumps(token, separators=(',', ':'), ensure_ascii=False)}",
    ]


def _crypt_section(crypt: dict[str, Any], section: str, remote: str) -> list[str]:
    # rclone 的 crypt 密码在配置里既可是 obscure 后的串，也可原样存放：
    # Reveal 解不开时返回输入本身，所以这里写 vault 里的原值即可。
    return [
        f"[{section}]",
        "type = crypt",
        f"remote = {remote}",
        f"password = {crypt.get('password', '')}",
        f"password2 = {crypt.get('password2', '')}",
    ]


def _render_rclone_conf(
    oauth: dict[str, Any] | None,
    crypt: dict[str, Any] | None,
    onedrive_accounts: list[tuple[str, dict[str, Any]]] | None = None,
    onedrive_primary: str = "",
) -> str:
    """单账号（遗留 drive/oauth）渲染：产出与多账号改造前完全一致。"""
    blocks: list[list[str]] = []
    if oauth is not None:
        blocks.append(_drive_section(oauth, DRIVE_SECTION))
    if crypt is not None:
        blocks.append(_crypt_section(crypt, CRYPT_SECTION, CRYPT_REMOTE))
    blocks += _onedrive_blocks(onedrive_accounts or [], onedrive_primary, crypt)
    if not blocks:
        raise BackupError("vault 里没有 drive/oauth 或 drive/crypt，无法生成 rclone.conf")
    return "\n\n".join("\n".join(block) for block in blocks) + "\n"


def _onedrive_blocks(
    accounts: list[tuple[str, dict[str, Any]]],
    primary: str,
    crypt: dict[str, Any] | None,
) -> list[list[str]]:
    """OneDrive 段：[onedrive-<slug>] + 主账号别名 [onedrive]，crypt 与 Drive 并列。"""
    blocks: list[list[str]] = []
    for slug, oauth in accounts:
        blocks.append(_onedrive_section(oauth, f"{ONEDRIVE_SECTION}-{slug}"))
        if crypt is not None:
            blocks.append(
                _crypt_section(
                    crypt,
                    f"{ONEDRIVE_CRYPT_SECTION}-{slug}",
                    f"{ONEDRIVE_SECTION}-{slug}:colab-lab-backup",
                )
            )
    primary_oauth = next((oauth for slug, oauth in accounts if slug == primary), None)
    if primary_oauth is not None:
        blocks.append(_onedrive_section(primary_oauth, ONEDRIVE_SECTION))
        if crypt is not None:
            blocks.append(_crypt_section(crypt, ONEDRIVE_CRYPT_SECTION, ONEDRIVE_REMOTE))
    return blocks


def _render_rclone_conf_multi(
    accounts: list[tuple[str, dict[str, Any]]],
    crypt: dict[str, Any] | None,
    primary: str,
    onedrive_accounts: list[tuple[str, dict[str, Any]]] | None = None,
    onedrive_primary: str = "",
) -> str:
    """多账号渲染：每账号 [gdrive-<slug>]/[colab-lab-backup-<slug>]，
    末尾再附主账号别名 [gdrive]/[colab-lab-backup]，让 drive_scheduler 的
    `gdrive:` / `colab-lab-backup:` 同步链路语义保持不变。OneDrive 同理并列。"""
    blocks: list[list[str]] = []
    for slug, oauth in accounts:
        blocks.append(_drive_section(oauth, f"{DRIVE_SECTION}-{slug}"))
        if crypt is not None:
            blocks.append(
                _crypt_section(
                    crypt,
                    f"{CRYPT_SECTION}-{slug}",
                    f"{DRIVE_SECTION}-{slug}:colab-lab-backup",
                )
            )
    primary_oauth = next((oauth for slug, oauth in accounts if slug == primary), None)
    if primary_oauth is not None:
        blocks.append(_drive_section(primary_oauth, DRIVE_SECTION))
        if crypt is not None:
            blocks.append(_crypt_section(crypt, CRYPT_SECTION, CRYPT_REMOTE))
    blocks += _onedrive_blocks(onedrive_accounts or [], onedrive_primary, crypt)
    if not blocks:
        raise BackupError("vault 里没有 drive/onedrive 凭证或 crypt，无法生成 rclone.conf")
    return "\n\n".join("\n".join(block) for block in blocks) + "\n"


def materialize_rclone(
    vault_path: str | Path | None = None,
    config_path: str | Path | None = None,
    *,
    vault: Vault | None = None,
) -> dict[str, Any]:
    """从 vault 的 drive/* 条目生成 rclone.conf（原子写，0600）。

    多账号时每个 `drive/oauth/<slug>` 生成一组 `<slug>` 段，并按主账号补别名段。
    只有遗留 `drive/oauth`（单账号时代）时，产出与改造前完全一致。
    返回的字典只含非敏感信息（路径、字节数、section 名、account、primary）。
    """
    v = vault or Vault(vault_path or default_vault_path(), default_key_path())
    target = Path(config_path or default_rclone_config()).expanduser()
    # 物化前先抹掉已停用 GCP 项目的 client：vault 与生成的 conf 都不再带它们。
    strip_suspended_drive_clients(v)
    names = v.names()
    crypt = v.get(DRIVE_CRYPT_ENTRY) if DRIVE_CRYPT_ENTRY in names else None
    od_slugs = onedrive_account_slugs(v)
    od_accounts = [(slug, v.get(ONEDRIVE_ACCOUNT_PREFIX + slug)) for slug in od_slugs]
    od_primary = resolve_onedrive_slug(v, od_slugs)
    slugs = sorted(
        name[len(DRIVE_ACCOUNT_PREFIX) :] for name in names if name.startswith(DRIVE_ACCOUNT_PREFIX)
    )
    sections: list[str] = []
    if slugs:
        accounts = [(slug, v.get(DRIVE_ACCOUNT_PREFIX + slug)) for slug in slugs]
        primary = resolve_primary_slug(v, slugs)
        data = _render_rclone_conf_multi(
            accounts, crypt, primary, od_accounts, od_primary
        ).encode("utf-8")
        for slug, _oauth in accounts:
            sections.append(f"{DRIVE_SECTION}-{slug}")
            if crypt is not None:
                sections.append(f"{CRYPT_SECTION}-{slug}")
        if primary:
            sections.append(DRIVE_SECTION)
            if crypt is not None:
                sections.append(CRYPT_SECTION)
        account = next((o.get("account", "") for s, o in accounts if s == primary), "")
    else:
        oauth = v.get(DRIVE_OAUTH_ENTRY) if DRIVE_OAUTH_ENTRY in names else None
        primary = ""
        data = _render_rclone_conf(oauth, crypt, od_accounts, od_primary).encode("utf-8")
        sections = [
            name for name, present in ((DRIVE_SECTION, oauth), (CRYPT_SECTION, crypt)) if present
        ]
        account = (oauth or {}).get("account", "")
    for slug, _oauth in od_accounts:
        sections.append(f"{ONEDRIVE_SECTION}-{slug}")
        if crypt is not None:
            sections.append(f"{ONEDRIVE_CRYPT_SECTION}-{slug}")
    if od_primary:
        sections.append(ONEDRIVE_SECTION)
        if crypt is not None:
            sections.append(ONEDRIVE_CRYPT_SECTION)
    _write_file_0600(target, data)
    return {
        "config": str(target),
        "bytes": len(data),
        "sections": sections,
        "account": account,
        "primary": primary,
        "onedrive_account": next(
            (o.get("account", "") for s, o in od_accounts if s == od_primary), ""
        ),
        "onedrive_primary": od_primary,
    }


def ensure_rclone_config(
    vault_path: str | Path | None = None, config_path: str | Path | None = None
) -> Path | None:
    """rclone.conf 缺失且 vault 有 Drive 条目时按需物化；否则什么都不做。"""
    target = Path(config_path or default_rclone_config()).expanduser()
    if target.exists():
        return None
    try:
        v = Vault(vault_path or default_vault_path(), default_key_path())
        names = v.names()
    except (VaultError, OSError):
        return None
    has_account = any(name.startswith(DRIVE_ACCOUNT_PREFIX) for name in names)
    has_onedrive = any(name.startswith(ONEDRIVE_ACCOUNT_PREFIX) for name in names)
    if (
        not has_account
        and not has_onedrive
        and DRIVE_OAUTH_ENTRY not in names
        and DRIVE_CRYPT_ENTRY not in names
    ):
        return None
    materialize_rclone(config_path=target, vault=v)
    return target


def set_drive_primary(vault: Vault, slug: str) -> None:
    """把主账号指向 slug；slug 不属于现有账号时抛 BackupError。"""
    if slug not in drive_account_slugs(vault):
        raise BackupError(f"没有这个 Drive 账号：{slug}")
    vault.put(DRIVE_PRIMARY_ENTRY, {"slug": slug}, {"source": "admin"})


def migrate_drive_oauth(vault: Vault) -> str | None:
    """把遗留单账号 `drive/oauth` 迁移成 `drive/oauth/<slug>`，返回迁到的 slug。

    只在没有分账号条目时执行，迁移成功后删除遗留键；重复调用幂等。
    """
    names = vault.names()
    if DRIVE_OAUTH_ENTRY not in names or drive_account_slugs(vault):
        return None
    oauth = vault.get(DRIVE_OAUTH_ENTRY)
    slug = drive_slug_from_email(oauth.get("account", "")) or LEGACY_DEFAULT_SLUG
    vault.put(DRIVE_ACCOUNT_PREFIX + slug, oauth, vault.meta(DRIVE_OAUTH_ENTRY))
    vault.delete(DRIVE_OAUTH_ENTRY)
    if DRIVE_PRIMARY_ENTRY not in vault.names():
        vault.put(DRIVE_PRIMARY_ENTRY, {"slug": slug}, {"source": "migration"})
    return slug


def get_drive_oauth(vault: Vault, slug: str) -> dict[str, Any] | None:
    """取指定账号的 oauth 记录；分账号条目优先，遗留键仅在 slug 缺省时兜底。"""
    name = DRIVE_ACCOUNT_PREFIX + slug
    if name in vault.names():
        return vault.get(name)
    if not slug and DRIVE_OAUTH_ENTRY in vault.names():
        return vault.get(DRIVE_OAUTH_ENTRY)
    return None


def delete_drive_account(vault: Vault, slug: str) -> bool:
    """删除某账号的 oauth 条目；被删的是主账号时顺带把主账号让给剩余首个。"""
    removed = vault.delete(DRIVE_ACCOUNT_PREFIX + slug)
    remaining = drive_account_slugs(vault)
    if removed:
        if remaining:
            if resolve_primary_slug(vault, remaining) not in remaining:
                vault.put(DRIVE_PRIMARY_ENTRY, {"slug": remaining[0]}, {"source": "admin"})
        elif DRIVE_PRIMARY_ENTRY in vault.names():
            vault.delete(DRIVE_PRIMARY_ENTRY)
    return removed


# ── OneDrive：vault 存储 / rclone 目标选择 ──────────────────────────────────
#
# OneDrive 的 token 单独放在 `onedrive/oauth/<slug>`，与 drive/* 完全隔离；
# rclone.conf 里 [onedrive] 段的 client 留空，授权走 rclone 的 onedrive 后端
# （Microsoft Graph），实际上传/下载也只走 rclone，不另写 Graph 客户端。


def onedrive_account_slugs(vault: Vault) -> list[str]:
    return sorted(
        name[len(ONEDRIVE_ACCOUNT_PREFIX) :]
        for name in vault.names()
        if name.startswith(ONEDRIVE_ACCOUNT_PREFIX)
    )


def resolve_onedrive_slug(vault: Vault, slugs: list[str] | None = None) -> str:
    slugs = sorted(slugs) if slugs is not None else onedrive_account_slugs(vault)
    if not slugs:
        return ""
    if ONEDRIVE_PRIMARY_ENTRY in vault.names():
        try:
            chosen = str(vault.get(ONEDRIVE_PRIMARY_ENTRY).get("slug") or "")
        except VaultError:
            chosen = ""
        if chosen in slugs:
            return chosen
    return slugs[0]


def get_onedrive_oauth(vault: Vault, slug: str) -> dict[str, Any] | None:
    name = ONEDRIVE_ACCOUNT_PREFIX + slug
    return vault.get(name) if name in vault.names() else None


def set_onedrive_primary(vault: Vault, slug: str) -> None:
    if slug not in onedrive_account_slugs(vault):
        raise BackupError(f"没有这个 OneDrive 账号：{slug}")
    vault.put(ONEDRIVE_PRIMARY_ENTRY, {"slug": slug}, {"source": "admin"})


def delete_onedrive_account(vault: Vault, slug: str) -> bool:
    """删除 OneDrive 账号；主账号被删时顺手让位，不碰任何 drive/* 条目。"""
    removed = vault.delete(ONEDRIVE_ACCOUNT_PREFIX + slug)
    remaining = onedrive_account_slugs(vault)
    if removed:
        if remaining:
            if resolve_onedrive_slug(vault, remaining) not in remaining:
                vault.put(
                    ONEDRIVE_PRIMARY_ENTRY, {"slug": remaining[0]}, {"source": "admin"}
                )
        elif ONEDRIVE_PRIMARY_ENTRY in vault.names():
            vault.delete(ONEDRIVE_PRIMARY_ENTRY)
    return removed


def get_backup_target(vault: Vault | None = None) -> dict[str, str]:
    """当前备份目标；默认仍是 gdrive:colab-lab-data（行为不变）。"""
    v = vault or Vault(default_vault_path(), default_key_path())
    target = {
        "provider": "gdrive",
        "data_remote": config.data_remote(),
        "backup_remote": config.backup_remote(),
        "quota_remote": DEFAULT_QUOTA_REMOTE,
    }
    if BACKUP_TARGET_ENTRY not in v.names():
        return target
    try:
        stored = v.get(BACKUP_TARGET_ENTRY)
    except VaultError:
        return target
    provider = str(stored.get("provider") or "gdrive")
    if provider == "onedrive" and onedrive_account_slugs(v):
        target.update(
            provider="onedrive",
            data_remote=ONEDRIVE_DATA_REMOTE,
            backup_remote=ONEDRIVE_BACKUP_REMOTE,
            quota_remote=f"{ONEDRIVE_SECTION}:",
        )
    return target


def set_backup_target(
    vault: Vault, provider: str, *, data_remote: str = "", backup_remote: str = ""
) -> dict[str, str]:
    if provider not in ("gdrive", "onedrive"):
        raise BackupError(f"未知备份目标：{provider!r}（只支持 gdrive / onedrive）")
    if provider == "onedrive" and not onedrive_account_slugs(vault):
        raise BackupError("还没有 OneDrive 账号，先授权再切换备份目标")
    if data_remote:
        _split_remote(data_remote)
    if backup_remote:
        _split_remote(backup_remote)
    value = {
        "provider": provider,
        "data_remote": data_remote
        or (ONEDRIVE_DATA_REMOTE if provider == "onedrive" else config.data_remote()),
        "backup_remote": backup_remote
        or (ONEDRIVE_BACKUP_REMOTE if provider == "onedrive" else config.backup_remote()),
        "quota_remote": (
            f"{ONEDRIVE_SECTION}:" if provider == "onedrive" else DEFAULT_QUOTA_REMOTE
        ),
    }
    vault.put(BACKUP_TARGET_ENTRY, value, {"source": "admin"})
    return value


def estimate_backup_bytes(
    vault_path: str | Path | None = None, data_dir: str | Path | None = None
) -> dict[str, int]:
    """备份前估算要上传的字节数（vault 本体 + 业务数据目录，不读任何 secret）。"""
    vault_bytes = 0
    vault_file = Path(vault_path or default_vault_path()).expanduser()
    if vault_file.is_file():
        vault_bytes = vault_file.stat().st_size
    data_bytes = 0
    if data_dir:
        root = Path(data_dir).expanduser()
        if root.is_dir():
            for path in root.rglob("*"):
                if path.is_file() and not path.is_symlink():
                    data_bytes += path.stat().st_size
    return {
        "vault_bytes": vault_bytes,
        "data_bytes": data_bytes,
        "required_bytes": vault_bytes + data_bytes,
    }


def check_capacity(
    quota: dict[str, int] | None, required_bytes: int, *, free_limit: int | None = None
) -> dict[str, Any]:
    """OneDrive 容量预估：可用空间不足或免费版投影超 5 GiB 就拒绝。

    `quota` 来自 `rclone about onedrive:`；M365 账号 total 通常是 1 TB，这时只按
    实际 free 判断；免费账号（total <= 6 GiB）再叠一层 5 GiB 上限提示。
    """
    quota = quota or {}
    used = max(int(quota.get("used") or 0), 0)
    total = max(int(quota.get("total") or 0), 0)
    free = int(quota.get("free") if quota.get("free") is not None else max(total - used, 0))
    free = max(free, 0)
    personal = 0 < total <= int(ONEDRIVE_FREE_LIMIT_BYTES * 1.2)
    budget = free
    message = ""
    if personal:
        budget = min(budget, max(ONEDRIVE_FREE_LIMIT_BYTES - used, 0))
        if used + required_bytes > ONEDRIVE_FREE_LIMIT_BYTES:
            message = "OneDrive 免费版只有 5 GiB，预估写入后会超限；请清理远端或改用 M365/其他远端"
    if required_bytes > budget:
        ok = False
        if not message:
            message = f"OneDrive 可用空间不足：需要 {required_bytes} 字节，只有 {budget} 字节"
    else:
        ok = True
    return {
        "ok": ok,
        "personal": personal,
        "required_bytes": int(required_bytes),
        "free_bytes": free,
        "budget_bytes": budget,
        "total_bytes": total,
        "used_bytes": used,
        "projected_used_bytes": used + int(required_bytes),
        "limit_bytes": ONEDRIVE_FREE_LIMIT_BYTES if personal else None,
        "message": message,
    }


def _read_secret_file(path: Path) -> str:
    try:
        return path.read_text().strip()
    except OSError:
        return ""


def _backup_original(path: Path) -> str | None:
    """把明文原文件备份成 <name>.bak（已存在则保留，不覆盖）。返回备份路径。"""
    if not path.exists():
        return None
    backup = path.with_name(path.name + ".bak")
    if backup.exists():
        return str(backup)
    _write_file_0600(backup, path.read_bytes())
    return str(backup)


def migrate_drive(
    *,
    config_path: str | Path | None = None,
    vault_path: str | Path | None = None,
    crypt_dir: str | Path | None = None,
    account: str = "",
    backup_originals: bool = True,
    delete_plaintext: bool = False,
) -> dict[str, Any]:
    """把现 rclone.conf 的 [gdrive] + 两个 crypt 密码文件一次性迁入 vault。

    步骤与设计 §2 一致：读 → 写 vault → 备份 .bak → 从 vault 重新物化。
    `delete_plaintext=True` 时在物化成功后删除 crypt-password*.txt（vault 成为唯一来源）。
    """
    cfg = Path(config_path or default_rclone_config()).expanduser()
    if not cfg.exists():
        raise BackupError(f"rclone 配置文件不存在：{cfg}")
    cp = configparser.RawConfigParser()
    cp.read(cfg)
    if not cp.has_section(DRIVE_SECTION):
        raise BackupError(f"rclone.conf 缺少 [{DRIVE_SECTION}] 段")
    section = cp[DRIVE_SECTION]
    try:
        token = json.loads(section.get("token") or "{}")
    except json.JSONDecodeError as exc:
        raise BackupError("rclone.conf 的 [gdrive] token 不是合法 JSON") from exc
    if not isinstance(token, dict):
        raise BackupError("rclone.conf 的 [gdrive] token 不是对象")

    cdir = Path(crypt_dir or config.config_dir())
    pw_files = [cdir / name for name in CRYPT_PASSWORD_FILES]
    passwords = [_read_secret_file(p) for p in pw_files]
    if not any(passwords) and cp.has_section(CRYPT_SECTION):
        # 回退：直接从现有 crypt 段取值（老部署可能没有那两个文件）。
        csec = cp[CRYPT_SECTION]
        passwords = [csec.get("password", ""), csec.get("password2", "")]

    v = Vault(vault_path or default_vault_path(), default_key_path())
    client_id = section.get("client_id", "")
    client_secret = section.get("client_secret", "")
    if _is_suspended_client_id(client_id):
        # 已停用的 GCP 项目 client 不再进 vault；token 也需重新授权才能用。
        client_id, client_secret = "", ""
    oauth = {
        "client_id": client_id,
        "client_secret": client_secret,
        "access_token": token.get("access_token", ""),
        "refresh_token": token.get("refresh_token", ""),
        "expiry": token.get("expiry", ""),
        "token_type": token.get("token_type") or "Bearer",
        "scope": section.get("scope") or DEFAULT_DRIVE_SCOPE,
        "account": account,
    }
    slug = drive_slug_from_email(account) or LEGACY_DEFAULT_SLUG
    v.put(
        DRIVE_ACCOUNT_PREFIX + slug,
        oauth,
        {"source": "rclone-migration", **({"account": account} if account else {})},
    )
    if DRIVE_PRIMARY_ENTRY not in v.names():
        v.put(DRIVE_PRIMARY_ENTRY, {"slug": slug}, {"source": "rclone-migration"})
    v.put(
        DRIVE_CRYPT_ENTRY,
        {"password": passwords[0], "password2": passwords[1]},
        {"source": "rclone-migration"},
    )

    backed_up: list[str] = []
    if backup_originals:
        for path in [cfg, *pw_files]:
            made = _backup_original(path)
            if made:
                backed_up.append(made)

    materialized = materialize_rclone(config_path=cfg, vault=v)

    deleted: list[str] = []
    if delete_plaintext:
        for path in pw_files:
            try:
                path.unlink()
                deleted.append(str(path))
            except FileNotFoundError:
                continue

    return {
        "vault": str(v.path),
        "config": materialized["config"],
        "account": account,
        "slug": slug,
        "primary": materialized.get("primary", slug),
        "backed_up": backed_up,
        "deleted_plaintext": deleted,
        "entries": [DRIVE_ACCOUNT_PREFIX + slug, DRIVE_CRYPT_ENTRY],
    }


# ── CLI ─────────────────────────────────────────────────────────────────────


def _human_status(value: dict[str, Any]) -> str:
    lines = [f"remote: {value['remote_file']}"]
    local = value.get("local")
    lines.append(
        f"local : {local['path']}  {local['size']} bytes  sha256 {local['sha256'][:16]}  {local['mtime']}"
        if local
        else "local : 不存在"
    )
    remote = value.get("remote_stat") or {}
    lines.append(
        f"remote: {remote.get('size')} bytes  {remote.get('modtime')}"
        if "error" not in remote
        else f"remote: 不可读（{remote['error'][:160]}）"
    )
    state = value.get("state") or {}
    lines.append(
        f"state : {'in sync' if value.get('in_sync') else 'stale/missing'}"
        f"  last={state.get('uploaded_at', '?')}  sha256={str(state.get('sha256', ''))[:16]}"
    )
    if state.get("degraded"):
        lines.append(
            f"degraded: true  error_class={state.get('error_class', '?')}"
            f"  failures={state.get('consecutive_failures', '?')}"
            f"  next_retry_at={state.get('next_retry_at', 0)}"
            f"  last_error={str(state.get('last_error', ''))[:160]}"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="凭证库异地备份 / 恢复（rclone）")
    ap.add_argument("--vault", default=None, help=f"本地仓库（默认 {default_vault_path()}）")
    ap.add_argument(
        "--key-file", default=None, help=f"密钥文件（恢复校验用，默认 {default_key_path()}）"
    )
    ap.add_argument(
        "--remote", default=config.backup_remote(), help=f"rclone remote（默认 {DEFAULT_REMOTE}）"
    )
    ap.add_argument("--rclone", default=config.rclone_bin())
    ap.add_argument("--config", default=None, help="rclone 配置文件（必须 0600）")
    ap.add_argument(
        "--state-file", default=None, help=f"备份状态文件（默认 {default_state_path()}）"
    )
    ap.add_argument("--timeout", type=float, default=RCLONE_TIMEOUT_S)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_backup = sub.add_parser("backup", help="把 vault.json 的密文备份到远端")
    p_backup.add_argument("--force", action="store_true", help="即使本地未变化也上传")
    p_backup.add_argument("--no-verify", action="store_true", help="上传后不下载回验")
    p_backup.add_argument("--dry-run", action="store_true")
    p_backup.add_argument(
        "--prune-history-days",
        type=int,
        default=0,
        help="可选：删除历史目录中超过 N 天的旧版本（默认不删）",
    )

    p_restore = sub.add_parser("restore", help="从远端恢复")
    p_restore.add_argument("--to", default=None, help="目标路径（默认 <vault>.restored）")
    p_restore.add_argument(
        "--in-place", action="store_true", help="替换线上 vault（会先留 .pre-restore）"
    )
    p_restore.add_argument("--force", action="store_true", help="允许覆盖已存在的目标")
    p_restore.add_argument(
        "--no-decrypt-check", action="store_true", help="跳过逐条解密校验（不推荐）"
    )
    p_restore.add_argument("--dry-run", action="store_true")

    p_status = sub.add_parser("status", help="显示本地/远端/上次备份状态")
    p_status.add_argument("--json", action="store_true")

    sub.add_parser("materialize", help="从 vault 的 drive/* 条目生成 rclone.conf（0600）")

    p_migrate = sub.add_parser("migrate-drive", help="把现 rclone.conf 的 Drive 凭证迁入 vault")
    p_migrate.add_argument("--account", default="", help="Drive 账号邮箱（仅备注，可空）")
    p_migrate.add_argument(
        "--crypt-dir", default=None, help="crypt-password*.txt 所在目录（默认 COLAB_LAB_CONFIG）"
    )
    p_migrate.add_argument(
        "--no-backup", action="store_true", help="不把旧 rclone.conf / crypt 密码文件备份成 .bak"
    )
    p_migrate.add_argument(
        "--delete-plaintext",
        action="store_true",
        help="物化成功后删除 crypt-password*.txt（确认验证通过后再用）",
    )

    args = ap.parse_args(argv)
    try:
        if args.cmd == "materialize":
            result = materialize_rclone(args.vault, args.config)
            print(
                f"已生成 {result['config']}（{result['bytes']} 字节，"
                f"sections: {', '.join(result['sections']) or '空'}）"
            )
            return 0

        if args.cmd == "migrate-drive":
            result = migrate_drive(
                config_path=args.config,
                vault_path=args.vault,
                crypt_dir=args.crypt_dir,
                account=args.account,
                backup_originals=not args.no_backup,
                delete_plaintext=args.delete_plaintext,
            )
            print(f"已迁入 {result['vault']}：{', '.join(result['entries'])}")
            print(f"已从 vault 重新生成 {result['config']}")
            if result["backed_up"]:
                print(f"已备份原文件：{', '.join(result['backed_up'])}")
            if result["deleted_plaintext"]:
                print(f"已删除明文：{', '.join(result['deleted_plaintext'])}")
            return 0

        if args.cmd == "backup":
            result = backup(
                args.vault,
                remote=args.remote,
                rclone=args.rclone,
                config=args.config,
                state_file=args.state_file,
                force=args.force,
                verify=not args.no_verify,
                dry_run=args.dry_run,
                timeout=args.timeout,
            )
            if result["status"] == "dry-run":
                print("dry-run:", " ".join(result["argv"]))
                print("history:", " ".join(result["history_argv"]))
            elif result["status"] == "unchanged":
                print(
                    f"backup unchanged：{result['remote_file']}"
                    f"（{result['size']} bytes，sha256 {result['sha256'][:16]}）"
                )
            elif result.get("degraded"):
                # Fail-open：镜像不可达时退出 0，避免阻塞补台；状态里保留真行。
                print(
                    f"backup degraded (fail-open)：{result['remote_file']}"
                    f"  error_class={result['error_class']}  attempts={result.get('attempts')}"
                    f"  error={result.get('error', '')[:200]}",
                    file=sys.stderr,
                )
                if result.get("history_error"):
                    print(f"警告：历史版本归档失败：{result['history_error']}", file=sys.stderr)
            else:
                print(
                    f"backup ok：{result['vault']} -> {result['remote_file']}"
                    f"（{result['size']} bytes，sha256 {result['sha256'][:16]}，"
                    f"verified={result['verified']}）"
                )
                if result.get("history_file"):
                    print(f"history: {result['history_file']}")
                if result.get("history_error"):
                    print(f"警告：历史版本归档失败：{result['history_error']}", file=sys.stderr)
            if (
                args.prune_history_days > 0
                and result["status"] != "dry-run"
                and not result.get("degraded")
            ):
                _remote_dir, _file, history = remote_paths(args.remote)
                rc = Rclone(args.rclone, config=args.config, timeout=args.timeout)
                try:
                    rc.run("delete", "--min-age", f"{args.prune_history_days}d", history)
                    print(f"history pruned：>{args.prune_history_days} days under {history}")
                except BackupError as exc:
                    # 历史目录可能还不存在；清理失败不影响本次备份结果。
                    print(f"警告：历史清理失败：{exc}", file=sys.stderr)
            return 0

        if args.cmd == "restore":
            result = restore(
                remote=args.remote,
                vault_path=args.vault,
                key_path=args.key_file,
                to=args.to,
                in_place=args.in_place,
                force=args.force,
                decrypt_check=not args.no_decrypt_check,
                dry_run=args.dry_run,
                rclone=args.rclone,
                config=args.config,
                timeout=args.timeout,
            )
            if result["status"] == "dry-run":
                print("dry-run:", " ".join(result["argv"]), "->", result["target"])
            else:
                print(
                    f"restore ok：{result['remote_file']} -> {result['target']}"
                    f"（{result['entries']} 条，解密校验 {result['validated']} 条）"
                )
            return 0

        if args.cmd == "status":
            value = status(
                remote=args.remote,
                vault_path=args.vault,
                config=args.config,
                state_file=args.state_file,
                rclone=args.rclone,
                timeout=args.timeout,
            )
            print(
                json.dumps(value, indent=2, ensure_ascii=False)
                if args.json
                else _human_status(value)
            )
            return 0
    except (BackupError, VaultError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
