#!/usr/bin/env python3
"""Drive 存储调度层（Phase 2：业务数据快照同步，**不与租约轮转联动**）。

设计修订版（见 docs/drive-credentials-and-scheduler-design-20261126.md §4）把重心
放在「数据怎么存在 Drive 上」，而不是去追轮转事件。控制面本地始终是真源，Drive
只是异地副本；轮转丢数据由存储模型本身兜底。本模块不感知租约、不接
`rotation_controller`、不改 `scheduler.py`。

三个触发器：

* **T1 定时**：每 30 分钟跑一次（vault 备份 + 可选数据同步）。
* **T2 里程碑**：爬取 / 回测完成时由调用方直接 `sync_once(trigger="t2")`。
* **T5 手动**：管理页面 / CLI 手动触发。

存储布局（crypt 远端之下的 `data/` 目录）::

    data/blobs/<sha[:2]>/<sha256>                  # 内容寻址块，同一内容只存一份
    data/snapshots/<YYYYMMDDTHHMMSSZ>-<rand>/manifest.json
    data/latest.json                               # 只由控制面原子更新

每个快照只存一份 `manifest.json`，列出每个文件的相对路径 / 字节数 / sha256 /
行数，并指向它引用的 blob。同一 sha256 的 blob 只上传一次：第二次快照里未变的
文件不再重复上传，恢复时按 manifest 把 blob 还原到相对路径。

`latest.json` 是「发布」的最后一步，必须先写临时文件再 rename；读取方只认
latest.json 指到的快照，不直接扫目录。GC 保留最近 N 个快照，但永不删 latest
指向的那一个；`prune_blobs` 只删没有任何存活快照引用的 blob。

配额：同步前用 `rclone about` + 本次增量评估，投影用量超过 5 GiB 阈值时**告警并
拒绝写入**（`QuotaAlert`），除非显式 `allow_over_quota=True`。

复用 `vault_backup.py` 的 `Rclone` 与状态文件格式，复用 `scheduler.py` 的
`backoff_seconds`；不重复造轮子。
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import config  # noqa: E402
import scheduler as sch  # noqa: E402
import vault_backup  # noqa: E402

STATE_VERSION = 2
SYNC_STATE_NAME = "drive-sync.json"
#: 本地 sha256 缓存，按 (size, mtime_ns) 命中，避免每次都重读整棵树。
DATA_CACHE_NAME = "drive-sync-index.json"
DEFAULT_DATA_REMOTE = "gdrive:colab-lab-data"
#: T1 间隔：与 cron 保持一致（每 30 分钟）。这里只作为文档/常量，不内建线程。
T1_INTERVAL_S = 30 * 60
#: 保留最近多少个快照。GC 永远跳过 latest.json 指向的那一个。
KEEP_SNAPSHOTS = 7
#: Drive 用量评估阈值：投影用量超过 5 GiB 就该考虑对象存储（设计 §4 配额一节）。
QUOTA_EVAL_BYTES = 5 * 1024**3
#: manifest 是自描述 JSON，正常远小于此；防止把超大对象当 manifest 读进内存。
MAX_MANIFEST_BYTES = 64 * 1024**2
RCLONE_TIMEOUT_S = vault_backup.RCLONE_TIMEOUT_S
BLOB_PREFIX = "blobs"
MANIFEST_VERSION = 2
#: blob 批量上传的并行度。逐文件 `copyto` 太慢（每次一个 rclone 进程），
#: 用 `rclone copy --transfers N` 一次上传整批。实测 16 路比 8 路快约一倍
#: （小文件 ~5.4 vs 3.3 files/s），再往上收益递减。
BLOB_TRANSFERS = 16
#: 整批上传的软上限（秒）。1.5 GiB 全量在 15 GiB 盘上远小于此。
UPLOAD_TIMEOUT_S = 6 * 3600
_TEXT_SUFFIXES = {".jsonl", ".ndjson", ".json", ".csv", ".tsv", ".txt", ".log", ".md", ".py"}

#: Phase 2 数据同步默认排除：日志、临时文件、版本库内部、缓存目录。
DEFAULT_EXCLUDES: tuple[str, ...] = (
    "logs/**",
    "**/logs/**",
    "*.log",
    "**/*.log",
    ".git/**",
    "**/.git/**",
    "__pycache__/**",
    "**/__pycache__/**",
    "node_modules/**",
    "**/node_modules/**",
    ".ipynb_checkpoints/**",
    "**/.ipynb_checkpoints/**",
    "*.tmp",
    "**/*.tmp",
    "*.temp",
    "**/*.temp",
    "*.swp",
    "**/*.swp",
    ".DS_Store",
    "**/.DS_Store",
)

_SECRET_RE = re.compile(r"(ya\d+\.[A-Za-z0-9_\-]{10})[A-Za-z0-9_\-]{6,}")


class SyncError(Exception):
    """快照 / 读取 / 发布 / 恢复失败。"""


class QuotaAlert(SyncError):
    """投影用量超过阈值；按设计拒绝写入，等待人工评估。"""

    def __init__(self, quota: dict[str, Any]) -> None:
        self.quota = quota
        super().__init__(
            "Drive 配额投影 "
            f"{quota.get('projected')} 字节超过阈值 {quota.get('threshold')}"
            f"（used={quota.get('used')}，本次增量={quota.get('increment')}）；拒绝写入"
        )


def _scrub(text: str) -> str:
    return _SECRET_RE.sub(r"\1…", text or "")


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ── 远端路径 ────────────────────────────────────────────────────────────────


def join_remote(base: str, *segments: str) -> str:
    """把 `name:path` 形式的远端根与若干段拼接，保持单一冒号。"""
    if ":" not in base:
        raise SyncError(f"remote 必须是 rclone 形式 name:path：{base!r}")
    name, _, path = base.partition(":")
    parts = [path.strip("/")] + [str(s).strip("/") for s in segments if str(s)]
    full = "/".join(p for p in parts if p)
    return f"{name}:{full}"


def snapshot_stamp(now: float | None = None) -> str:
    ts = time.gmtime(time.time() if now is None else now)
    rand = os.urandom(3).hex()
    return time.strftime("%Y%m%dT%H%M%SZ", ts) + f"-{rand}"


def blob_remote(data_remote: str, sha256: str) -> str:
    sha = str(sha256)
    if len(sha) < 3:
        raise SyncError(f"非法 sha256：{sha!r}")
    return join_remote(data_remote, BLOB_PREFIX, sha[:2], sha)


# ── 数据范围 / 扫描 ─────────────────────────────────────────────────────────


def _match_any(rel: str, patterns: list[str] | tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatch(rel, pattern) for pattern in patterns)


def iter_data_files(
    local_dir: str | Path,
    includes: list[str] | tuple[str, ...] | None = None,
    excludes: list[str] | tuple[str, ...] | None = None,
):
    """按 include/exclude 遍历本地文件；排除软链接。返回 (绝对路径, 相对路径)。"""
    local = Path(local_dir)
    excl = excludes if excludes is not None else DEFAULT_EXCLUDES
    for path in sorted(local.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        rel = path.relative_to(local).as_posix()
        if includes and not _match_any(rel, includes):
            continue
        if _match_any(rel, excl):
            continue
        yield path, rel


def _is_text(path: Path) -> bool:
    return path.suffix.lower() in _TEXT_SUFFIXES


def _scan_file(path: Path, count_lines: bool) -> tuple[str, int, int | None]:
    """单次读取同时算 sha256 / 字节 / 行数（文本文件），避免二次读盘。"""
    digest = hashlib.sha256()
    size = 0
    lines = 0 if count_lines else None
    last = b""
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)
            if lines is not None:
                lines += chunk.count(b"\n")
            last = chunk[-1:]
    if lines is not None and size and last != b"\n":
        lines += 1
    return digest.hexdigest(), size, lines


def scan_dir(
    local_dir: str | Path,
    includes: list[str] | tuple[str, ...] | None = None,
    excludes: list[str] | tuple[str, ...] | None = None,
    cache: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """扫描目录并返回 manifest 条目；`cache` 按 (size, mtime_ns) 命中免重算 sha。"""
    cache = cache if cache is not None else {}
    entries: list[dict[str, Any]] = []
    for path, rel in iter_data_files(local_dir, includes, excludes):
        st = path.stat()
        rec = cache.get(rel)
        if (
            rec
            and rec.get("size") == st.st_size
            and rec.get("mtime_ns") == st.st_mtime_ns
            and rec.get("sha256")
        ):
            sha, size, lines = rec["sha256"], st.st_size, rec.get("lines")
        else:
            sha, size, lines = _scan_file(path, _is_text(path))
            cache[rel] = {
                "size": size,
                "mtime_ns": st.st_mtime_ns,
                "sha256": sha,
                "lines": lines,
            }
        entries.append({"path": rel, "bytes": size, "sha256": sha, "lines": lines, "blob": sha})
    present = {e["path"] for e in entries}
    for rel in list(cache):
        if rel not in present:
            cache.pop(rel)
    return entries


# ── manifest ────────────────────────────────────────────────────────────────


def _hash_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def build_manifest(
    snapshot: str, entries: list[dict[str, Any]], extra: dict[str, Any] | None = None
) -> dict[str, Any]:
    manifest: dict[str, Any] = {
        "version": MANIFEST_VERSION,
        "snapshot": snapshot,
        "created_at": _now_iso(),
        "files": entries,
        "total_bytes": sum(int(e.get("bytes") or 0) for e in entries),
    }
    if extra:
        manifest.update(extra)
    return manifest


def manifest_sha256(manifest: dict[str, Any]) -> str:
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _write_temp_0600(data: bytes) -> Path:
    fd, name = tempfile.mkstemp(prefix="colab-lab-snap-", suffix=".json")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    return Path(name)


def _download_to_temp(rc: vault_backup.Rclone, remote: str, *, suffix: str = ".bin") -> bytes:
    """把远端对象下到临时文件再读回；不套用 vault 的 16 MiB 上限（blob 可达几十 MB）。"""
    fd, name = tempfile.mkstemp(prefix="colab-lab-dl-", suffix=suffix)
    os.close(fd)
    tmp = Path(name)
    try:
        rc.copyto(remote, str(tmp))
        return tmp.read_bytes()
    finally:
        tmp.unlink(missing_ok=True)


def publish_latest(
    rc: vault_backup.Rclone,
    data_remote: str,
    snapshot: str,
    manifest_sha: str,
    *,
    updated_at: str | None = None,
) -> dict[str, Any]:
    """原子发布 latest.json：先传临时对象，再 moveto 到最终名。"""
    payload = {
        "snapshot": snapshot,
        "manifest_sha256": manifest_sha,
        "updated_at": updated_at or _now_iso(),
    }
    final = join_remote(data_remote, "latest.json")
    staging = join_remote(data_remote, f".latest.json.tmp-{snapshot}")
    tmp = _write_temp_0600(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode())
    try:
        rc.copyto(str(tmp), staging)
        rc.run("moveto", staging, final)
    finally:
        tmp.unlink(missing_ok=True)
    return payload


def read_latest(rc: vault_backup.Rclone, data_remote: str) -> dict[str, Any] | None:
    final = join_remote(data_remote, "latest.json")
    fd, name = tempfile.mkstemp(prefix="colab-lab-latest-", suffix=".json")
    os.close(fd)
    tmp = Path(name)
    try:
        rc.download(final, tmp)
        try:
            value = json.loads(tmp.read_text())
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        return value if isinstance(value, dict) else None
    except vault_backup.BackupError:
        return None
    finally:
        tmp.unlink(missing_ok=True)


def read_manifest(
    rc: vault_backup.Rclone, data_remote: str, snapshot: str
) -> dict[str, Any] | None:
    remote = join_remote(data_remote, "snapshots", snapshot, "manifest.json")
    try:
        data = _download_to_temp(rc, remote, suffix=".json")
    except vault_backup.BackupError:
        return None
    if len(data) > MAX_MANIFEST_BYTES:
        raise SyncError(f"manifest 异常大（{len(data)} 字节 > {MAX_MANIFEST_BYTES}）")
    try:
        value = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return value if isinstance(value, dict) else None


def latest_manifest(
    rc: vault_backup.Rclone, data_remote: str
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    latest = read_latest(rc, data_remote)
    if not latest or not latest.get("snapshot"):
        return None, latest
    return read_manifest(rc, data_remote, str(latest["snapshot"])), latest


# ── 配额 ────────────────────────────────────────────────────────────────────


def quota(rc: vault_backup.Rclone, remote: str = "gdrive:") -> dict[str, int]:
    cp = rc.run("about", remote)
    return vault_backup.parse_about(cp.stdout or "")


def quota_needs_object_storage(sizes: dict[str, int]) -> bool:
    return int(sizes.get("used") or 0) >= QUOTA_EVAL_BYTES


def _quota_payload(
    sizes: dict[str, int],
    increment: int,
    *,
    threshold: int = QUOTA_EVAL_BYTES,
    error: str | None = None,
) -> dict[str, Any]:
    used = int(sizes.get("used") or 0)
    total = int(sizes.get("total") or 0)
    projected = used + int(increment or 0)
    return {
        "used": used,
        "total": total,
        "free": int(sizes.get("free") or 0),
        "increment": int(increment or 0),
        "projected": projected,
        "threshold": int(threshold),
        "alert": projected > int(threshold),
        "checked_at": _now_iso(),
        "error": error,
    }


def evaluate_quota(
    rc: vault_backup.Rclone,
    increment: int,
    *,
    quota_remote: str = "gdrive:",
    threshold: int = QUOTA_EVAL_BYTES,
) -> dict[str, Any]:
    """同步前评估：`rclone about` + 本次增量 → 投影用量与告警标志。"""
    try:
        sizes = quota(rc, quota_remote)
        error = None
    except vault_backup.BackupError as exc:
        sizes = {}
        error = _scrub(str(exc))[:200]
    return _quota_payload(sizes, increment, threshold=threshold, error=error)


# ── 去重 / 快照 ─────────────────────────────────────────────────────────────


def remote_blob_hashes(rc: vault_backup.Rclone, data_remote: str) -> set[str]:
    """一次列出远端已存在的 blob（`lsf -R --files-only`），用于去重。"""
    try:
        cp = rc.run("lsf", "-R", "--files-only", join_remote(data_remote, BLOB_PREFIX))
    except vault_backup.BackupError:
        return set()
    found: set[str] = set()
    for line in (cp.stdout or "").splitlines():
        name = line.strip().rstrip("/").rsplit("/", 1)[-1]
        if name:
            found.add(name)
    return found


def _sha_paths(entries: list[dict[str, Any]], local: Path) -> dict[str, Path]:
    paths: dict[str, Path] = {}
    for entry in entries:
        sha = entry["sha256"]
        paths.setdefault(sha, local / entry["path"])
    return paths


def _stage_blobs(stage: Path, sha_paths: dict[str, Path], need: set[str]) -> tuple[bool, int]:
    """把待传 blob 硬链接到 stage/<sha[:2]>/<sha>；返回 (全硬链接成功, 文件数)。

    硬链接避免复制 1.5 GiB 再上传；跨文件系统（EXDEV）时退回复制。符号链接不行：
    rclone 默认不跟随符号链接，会静默跳过。
    """
    all_linked = True
    count = 0
    for sha in need:
        src = sha_paths[sha]
        dst = stage / sha[:2] / sha
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.link(src, dst)
        except OSError:
            all_linked = False
            if not dst.exists():
                shutil.copyfile(src, dst)
        count += 1
    return all_linked, count


def upload_blobs(
    rc: vault_backup.Rclone,
    data_remote: str,
    sha_paths: dict[str, Path],
    existing: set[str],
    *,
    transfers: int = BLOB_TRANSFERS,
    timeout: float = UPLOAD_TIMEOUT_S,
) -> tuple[set[str], int]:
    """把缺失的 blob 一次性并行上传到 `blobs/`；返回 (新上传的 sha 集合, 字节数)。

    逐文件 `copyto` 每个都要起一个 rclone 进程（实测 ~1.7s/次），1.8 万文件要几小时；
    改成先在本地 stage 目录按 `blobs/<sha[:2]>/<sha>` 布局硬链接好，再用一个
    `rclone copy --ignore-existing` 并行上传，单文件成本降到 API 往返。
    """
    need = {sha for sha in sha_paths if sha not in existing}
    if not need:
        return set(), 0
    sizes = {sha: sha_paths[sha].stat().st_size for sha in need}
    stage_root = Path(tempfile.mkdtemp(prefix="colab-lab-blobs-"))
    try:
        _stage_blobs(stage_root, sha_paths, need)
        rc.run(
            "copy",
            str(stage_root),
            join_remote(data_remote, BLOB_PREFIX),
            "--transfers",
            str(max(1, int(transfers))),
            "--checkers",
            str(max(1, int(transfers))),
            "--ignore-existing",
            timeout=timeout,
        )
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
    return need, sum(sizes.values())


def snapshot_from_dir(
    rc: vault_backup.Rclone,
    data_remote: str,
    local_dir: str | Path,
    *,
    stamp: str | None = None,
    extra: dict[str, Any] | None = None,
    includes: list[str] | tuple[str, ...] | None = None,
    excludes: list[str] | tuple[str, ...] | None = None,
    cache: dict[str, dict[str, Any]] | None = None,
    quota_sizes: dict[str, int] | None = None,
    quota_remote: str = "gdrive:",
    allow_over_quota: bool = False,
    dry_run: bool = False,
    transfers: int = BLOB_TRANSFERS,
) -> dict[str, Any]:
    """把一个本地目录写成内容寻址的 Drive 快照：blob → manifest → latest。

    未变的文件（sha256 已在远端 blob 里）不重复上传；整棵树与上一个快照完全一致时
    不发布新快照（返回 status="unchanged"）。投影用量超阈值且未 allow 时抛 QuotaAlert。
    """
    local = Path(local_dir)
    if not local.is_dir():
        raise SyncError(f"快照源不是目录：{local}")
    entries = scan_dir(local, includes, excludes, cache)
    unique: dict[str, int] = {}
    for entry in entries:
        unique.setdefault(entry["sha256"], int(entry["bytes"]))

    existing = remote_blob_hashes(rc, data_remote)
    increment = sum(size for sha, size in unique.items() if sha not in existing)
    quota_info = (
        evaluate_quota(rc, increment, quota_remote=quota_remote)
        if quota_sizes is None
        else _quota_payload(quota_sizes, increment)
    )

    prev, latest = latest_manifest(rc, data_remote)
    unchanged = False
    if prev is not None:
        prev_pairs = {(f.get("path"), f.get("sha256")) for f in prev.get("files", [])}
        cur_pairs = {(e["path"], e["sha256"]) for e in entries}
        prev_dir = (prev.get("source") or {}).get("dir")
        unchanged = prev_pairs == cur_pairs and (
            prev_dir is None or prev_dir == str(local.resolve())
        )

    if unchanged:
        return {
            "status": "unchanged",
            "snapshot": (latest or {}).get("snapshot") or prev.get("snapshot"),
            "manifest_sha256": (latest or {}).get("manifest_sha256"),
            "files": len(entries),
            "total_bytes": sum(int(e["bytes"]) for e in entries),
            "unique_bytes": sum(unique.values()),
            "uploaded_bytes": 0,
            "uploaded_files": 0,
            "reused_files": len(unique),
            "quota": quota_info,
            "snapshot_count": len(list_snapshots(rc, data_remote)),
            "latest": latest,
        }

    if dry_run:
        return {
            "status": "dry-run",
            "files": len(entries),
            "total_bytes": sum(int(e["bytes"]) for e in entries),
            "unique_files": len(unique),
            "unique_bytes": sum(unique.values()),
            "uploaded_bytes": increment,
            "uploaded_files": sum(1 for sha in unique if sha not in existing),
            "reused_files": sum(1 for sha in unique if sha in existing),
            "quota": quota_info,
        }

    if quota_info["alert"] and not allow_over_quota:
        raise QuotaAlert(quota_info)

    sha_paths = _sha_paths(entries, local)
    uploaded_set, uploaded_bytes = upload_blobs(
        rc,
        data_remote,
        sha_paths,
        existing,
        transfers=transfers,
        timeout=UPLOAD_TIMEOUT_S,
    )
    existing |= uploaded_set
    uploaded_files = len(uploaded_set)

    stamp = stamp or snapshot_stamp()
    manifest = build_manifest(
        stamp,
        entries,
        {
            **(extra or {}),
            "source": {
                "dir": str(local.resolve()),
                "includes": list(includes or []),
                "excludes": list(excludes if excludes is not None else DEFAULT_EXCLUDES),
                "file_count": len(entries),
            },
            "unique_bytes": sum(unique.values()),
            "sync": {
                "uploaded_files": uploaded_files,
                "uploaded_bytes": uploaded_bytes,
                "reused_files": len(unique) - uploaded_files,
            },
        },
    )
    data = json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")
    tmp = _write_temp_0600(data)
    try:
        rc.copyto(str(tmp), join_remote(data_remote, "snapshots", stamp, "manifest.json"))
    finally:
        tmp.unlink(missing_ok=True)
    sha = manifest_sha256(manifest)
    published = publish_latest(rc, data_remote, stamp, sha)
    return {
        "status": "ok",
        "snapshot": stamp,
        "manifest_sha256": sha,
        "files": len(entries),
        "total_bytes": manifest["total_bytes"],
        "unique_bytes": sum(unique.values()),
        "uploaded_bytes": uploaded_bytes,
        "uploaded_files": uploaded_files,
        "reused_files": len(unique) - uploaded_files,
        "quota": quota_info,
        "snapshot_count": len(list_snapshots(rc, data_remote)),
        "latest": published,
    }


# ── GC ──────────────────────────────────────────────────────────────────────


def list_snapshots(rc: vault_backup.Rclone, data_remote: str) -> list[str]:
    try:
        cp = rc.run("lsf", "--dirs-only", join_remote(data_remote, "snapshots"))
    except vault_backup.BackupError:
        return []
    rows = [line.strip().strip("/") for line in (cp.stdout or "").splitlines()]
    return sorted(r for r in rows if r and not r.startswith("."))


def gc_snapshots(
    rc: vault_backup.Rclone, data_remote: str, keep: int = KEEP_SNAPSHOTS
) -> list[str]:
    """保留最近 keep 个快照；绝不删除 latest.json 指向的那一个。"""
    snapshots = list_snapshots(rc, data_remote)
    protected = (read_latest(rc, data_remote) or {}).get("snapshot")
    stale = snapshots[:-keep] if keep > 0 else list(snapshots)
    removed: list[str] = []
    for name in stale:
        if name == protected:
            continue
        try:
            rc.run("purge", join_remote(data_remote, "snapshots", name))
        except vault_backup.BackupError:
            continue
        removed.append(name)
    return removed


def retained_blobs(rc: vault_backup.Rclone, data_remote: str) -> set[str]:
    """所有存活快照 manifest 引用到的 blob sha256 集合。"""
    refs: set[str] = set()
    for name in list_snapshots(rc, data_remote):
        manifest = read_manifest(rc, data_remote, name)
        if not manifest:
            continue
        for entry in manifest.get("files", []):
            sha = entry.get("blob") or entry.get("sha256")
            if sha:
                refs.add(str(sha))
    return refs


def prune_blobs(rc: vault_backup.Rclone, data_remote: str) -> list[str]:
    """删除没有任何存活快照引用的 blob（mark-and-sweep）。"""
    refs = retained_blobs(rc, data_remote)
    removed: list[str] = []
    for sha in sorted(remote_blob_hashes(rc, data_remote) - refs):
        try:
            rc.run("deletefile", blob_remote(data_remote, sha))
        except vault_backup.BackupError:
            continue
        removed.append(sha)
    return removed


# ── 恢复 / 校验 ─────────────────────────────────────────────────────────────


def _safe_rel(rel: str) -> bool:
    if not rel or rel.startswith("/") or rel.startswith("\\"):
        return False
    parts = Path(rel).parts
    return not any(p in ("..", "") for p in parts)


def _entry_remote(data_remote: str, snapshot: str, entry: dict[str, Any]) -> str:
    blob = entry.get("blob")
    if blob:
        return blob_remote(data_remote, str(blob))
    return join_remote(data_remote, "snapshots", snapshot, str(entry.get("path")))


def stage_blobs_for_restore(
    rc: vault_backup.Rclone,
    data_remote: str,
    shas: set[str],
    stage: Path,
    *,
    transfers: int = BLOB_TRANSFERS,
    timeout: float = UPLOAD_TIMEOUT_S,
) -> Path:
    """用一次 `rclone copy --files-from` 把整批 blob 拉到本地 stage 目录。

    逐文件 `copyto` 每次都起一个 rclone 进程（~1.7s），校验 1.8 万文件要几小时。
    这里把要拉取的 sha 写成文件清单，一次并行下载到 `stage/<sha[:2]>/<sha>`。
    """
    stage.mkdir(parents=True, exist_ok=True)
    listing = Path(tempfile.mkstemp(prefix="colab-lab-restore-list-", suffix=".txt")[1])
    try:
        listing.write_text("\n".join(f"{sha[:2]}/{sha}" for sha in sorted(shas)) + "\n")
        rc.run(
            "copy",
            join_remote(data_remote, BLOB_PREFIX),
            str(stage),
            "--files-from",
            str(listing),
            "--transfers",
            str(max(1, int(transfers))),
            "--checkers",
            str(max(1, int(transfers))),
            timeout=timeout,
        )
    finally:
        listing.unlink(missing_ok=True)
    return stage


def restore_snapshot(
    rc: vault_backup.Rclone,
    data_remote: str,
    snapshot: str | None = None,
    target_dir: str | Path | None = None,
    *,
    verify: bool = True,
    transfers: int = BLOB_TRANSFERS,
) -> dict[str, Any]:
    """从 Drive 拉回一个快照并逐个文件验 sha256。

    `target_dir` 为空时只做校验（下载到临时位置后比对，不落盘）。返回
    `{ok, snapshot, files, verified, errors, target}`；缺文件 / 哈希不符会进
    `errors` 且 `ok=False`（CLI 据此返回非零）。结构性问题（没有 latest / 读不到
    manifest / manifest 被篡改）直接抛 `SyncError`。

    整批 blob 用一次 `rclone copy --files-from` 拉回 stage，再逐个校验；同一 blob
    只下载一次（内容寻址天然去重），目标目录按 manifest 的相对路径还原。
    """
    latest = read_latest(rc, data_remote)
    expected_sha = None
    if snapshot is None:
        if not latest:
            raise SyncError("Drive 上没有 latest.json，无法确定快照")
        snapshot = str(latest.get("snapshot"))
        expected_sha = latest.get("manifest_sha256")
    manifest = read_manifest(rc, data_remote, snapshot)
    if manifest is None:
        raise SyncError(f"读不到快照 manifest：{snapshot}")
    if expected_sha and manifest_sha256(manifest) != expected_sha:
        raise SyncError(f"manifest sha256 与 latest.json 不一致（{snapshot} 可能被篡改或损坏）")

    files = manifest.get("files", [])
    target = Path(target_dir).expanduser() if target_dir else None
    errors: list[dict[str, Any]] = []
    verified = 0
    total_bytes = 0
    checked: dict[str, bool] = {}
    if target is not None:
        target.mkdir(parents=True, exist_ok=True)

    # 先把所有需要的 blob 一次拉回 stage（有 blobs/ 布局时）；旧快照（文件在
    # snapshots/<snap>/ 下）或不带 blob 字段时退回逐文件 copyto。
    shas = {
        str(e.get("blob") or e.get("sha256")) for e in files if (e.get("blob") or e.get("sha256"))
    }
    staged: dict[str, Path] = {}
    stage_root = Path(tempfile.mkdtemp(prefix="colab-lab-restore-"))
    try:
        if shas:
            try:
                stage_blobs_for_restore(rc, data_remote, shas, stage_root, transfers=transfers)
                for sha in shas:
                    local = stage_root / sha[:2] / sha
                    if local.is_file():
                        staged[sha] = local
            except vault_backup.BackupError:
                staged = {}  # 整批失败就退回逐文件下载 + 逐条报错

        for entry in files:
            rel = str(entry.get("path") or "")
            sha = str(entry.get("sha256") or "")
            if not _safe_rel(rel):
                errors.append({"path": rel, "error": "非法相对路径"})
                continue
            dest = target / rel if target is not None else None
            try:
                if sha and sha in staged:
                    src = staged[sha]
                else:
                    # 旧快照 / 批量下载未命中：逐文件拉回 stage。
                    src = (
                        stage_root / "fallback" / (sha or hashlib.sha256(rel.encode()).hexdigest())
                    )
                    src.parent.mkdir(parents=True, exist_ok=True)
                    rc.copyto(_entry_remote(data_remote, snapshot, entry), str(src))
            except vault_backup.BackupError as exc:
                if verify and sha:
                    checked[sha] = False
                errors.append({"path": rel, "sha256": sha, "error": _scrub(str(exc))[:200]})
                continue
            if verify and sha:
                if sha in checked and not checked[sha]:
                    errors.append(
                        {"path": rel, "sha256": sha, "error": "同一 blob 已在别处校验失败"}
                    )
                    continue
                if sha not in checked:
                    actual, _size = _hash_file(src)
                    checked[sha] = actual == sha
                if not checked[sha]:
                    errors.append({"path": rel, "sha256": sha, "error": "sha256 不一致"})
                    continue
            verified += 1
            total_bytes += int(entry.get("bytes") or 0)
            if dest is not None:
                dest.parent.mkdir(parents=True, exist_ok=True)
                # staged 里的 blob 可能被多个路径共享，用 copyfile（不搬走原件）。
                try:
                    shutil.copyfile(src, dest)
                except OSError as exc:
                    errors.append({"path": rel, "sha256": sha, "error": _scrub(str(exc))[:200]})
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
    return {
        "ok": not errors,
        "snapshot": snapshot,
        "files": len(files),
        "verified": verified,
        "bytes": total_bytes,
        "target": str(target) if target is not None else None,
        "errors": errors,
    }


def verify_snapshot(
    rc: vault_backup.Rclone, data_remote: str, snapshot: str | None = None
) -> dict[str, Any]:
    """只校验、不落盘：拉回快照的每个 blob 并比对 sha256。"""
    return restore_snapshot(rc, data_remote, snapshot, None, verify=True)


# ── 状态 ────────────────────────────────────────────────────────────────────


def default_state_path() -> Path:
    return config.state_dir() / SYNC_STATE_NAME


def default_cache_path() -> Path:
    return config.state_dir() / DATA_CACHE_NAME


def read_state(path: str | Path | None = None) -> dict[str, Any]:
    return vault_backup._read_state(Path(path or default_state_path()).expanduser())


def write_state(
    path: str | Path | None,
    value: dict[str, Any],
    *,
    sleep: Callable[[float], None] | None = None,
) -> bool:
    return vault_backup._write_state(
        Path(path or default_state_path()).expanduser(), value, sleep=sleep
    )


def load_cache(path: str | Path | None = None) -> dict[str, dict[str, dict[str, Any]]]:
    target = Path(path or default_cache_path()).expanduser()
    try:
        value = json.loads(target.read_text())
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    dirs = value.get("dirs") if isinstance(value, dict) else None
    return dirs if isinstance(dirs, dict) else {}


def save_cache(path: str | Path | None, dirs: dict[str, dict[str, Any]]) -> None:
    target = Path(path or default_cache_path()).expanduser()
    vault_backup._write_file_0600(
        target, json.dumps({"version": 1, "dirs": dirs}, ensure_ascii=False).encode("utf-8")
    )


# ── 触发器（T1 / T2 / T5）────────────────────────────────────────────────────


def sync_once(
    *,
    trigger: str = "t5",
    vault_path: str | Path | None = None,
    data_dir: str | Path | None = None,
    backup_remote: str | None = None,
    data_remote: str = DEFAULT_DATA_REMOTE,
    rclone_bin: str | None = None,
    config_path: str | None = None,
    runner: vault_backup.Runner | None = None,
    state_path: str | Path | None = None,
    cache_path: str | Path | None = None,
    includes: list[str] | None = None,
    excludes: list[str] | None = None,
    allow_over_quota: bool = False,
    quota_remote: str = "gdrive:",
    dry_run: bool = False,
    timeout: float = RCLONE_TIMEOUT_S,
    sleep: Callable[[float], None] | None = None,
) -> dict[str, Any]:
    """执行一次同步并落状态文件。

    T1 在退避窗口内直接跳过；T2/T5 是显式调用，不受退避阻止（手动重试必须能生效）。
    `data_dir` 给定时对其做内容寻址快照（Phase 2）。`dry_run=True` 只评估不写远端/
    状态，用于同步前估流量。Mirror/Drive 不可达时按统一分类降级，不阻塞补台。
    返回 `{"result": {...}, "state": {...}, "state_file": ...}`。
    """
    if trigger not in ("t1", "t2", "t5"):
        raise SyncError(f"未知触发器：{trigger!r}")
    state_file = Path(state_path or default_state_path()).expanduser()
    state = read_state(state_file)
    now = time.time()
    failures = int(state.get("consecutive_failures") or 0)
    next_retry = float(state.get("next_retry_at") or 0.0)

    if trigger == "t1" and failures > 0 and next_retry > now:
        return {
            "result": {
                "trigger": trigger,
                "status": "backoff",
                "next_retry_at": next_retry,
                "consecutive_failures": failures,
            },
            "state": state,
            "state_file": str(state_file),
        }

    bin_path = rclone_bin or config.rclone_bin()
    result: dict[str, Any] = {"trigger": trigger, "started_at": _now_iso()}
    cache_file = Path(cache_path or default_cache_path()).expanduser()
    cache_dirs = load_cache(cache_file)
    try:
        backup = vault_backup.backup(
            vault_path,
            remote=backup_remote or config.backup_remote(),
            rclone=bin_path,
            config=config_path,
            runner=runner,
            dry_run=dry_run,
            timeout=timeout,
            sleep=sleep,
        )
        if backup.get("degraded"):
            error_class = backup.get("error_class") or vault_backup.TRANSIENT
            permanent = error_class == vault_backup.PERMANENT
            failures += 1
            backoff = 0.0 if permanent else sch.backoff_seconds(failures)
            error = _scrub(str(backup.get("error") or "vault mirror degraded"))[:300]
            state.update(
                {
                    "version": STATE_VERSION,
                    "last_sync_at": _now_iso(),
                    "last_trigger": trigger,
                    "result": "degraded",
                    "status": "degraded",
                    "degraded": True,
                    "fail_open": True,
                    "error_class": error_class,
                    "consecutive_failures": failures,
                    "last_error": error,
                    "next_retry_at": (now + backoff) if not permanent else 0,
                    "alert": permanent,
                    "degraded_at": _now_iso(),
                    "vault_backup": {
                        "status": backup.get("status"),
                        "sha256": backup.get("sha256"),
                        "remote_file": backup.get("remote_file"),
                        "error_class": error_class,
                        "attempts": backup.get("attempts"),
                    },
                }
            )
            state_ok = write_state(state_file, state, sleep=sleep)
            result.update(
                status="fail",
                degraded=True,
                fail_open=True,
                error_class=error_class,
                error=error,
                backoff_s=backoff,
                vault_backup=backup.get("status"),
                attempts=backup.get("attempts"),
            )
            if not state_ok:
                result["state_degraded"] = True
            return {"result": result, "state": state, "state_file": str(state_file)}
        snapshot = None
        if data_dir:
            rc = vault_backup.Rclone(bin_path, config=config_path, runner=runner, timeout=timeout)
            local = Path(data_dir).expanduser()
            cache_key = str(local.resolve())
            cache = cache_dirs.setdefault(cache_key, {})
            snapshot = snapshot_from_dir(
                rc,
                data_remote,
                local,
                includes=includes,
                excludes=excludes,
                cache=cache,
                allow_over_quota=allow_over_quota,
                quota_remote=quota_remote,
                dry_run=dry_run,
            )
        if dry_run:
            result.update(status="dry-run", dry_run=True, vault_backup=backup.get("status"))
            if snapshot is not None:
                result["data"] = snapshot
            return {"result": result, "state": state, "state_file": str(state_file)}

        state.update(
            {
                "version": STATE_VERSION,
                "last_sync_at": _now_iso(),
                "last_trigger": trigger,
                "result": "ok",
                "status": "ok",
                "degraded": False,
                "fail_open": False,
                "error_class": "",
                "degraded_at": "",
                "consecutive_failures": 0,
                "last_error": "",
                "next_retry_at": 0,
                "vault_backup": {
                    "status": backup.get("status"),
                    "sha256": backup.get("sha256"),
                    "remote_file": backup.get("remote_file"),
                },
                "latest_snapshot": (snapshot or {}).get("snapshot") or state.get("latest_snapshot"),
                "alert": bool((snapshot or {}).get("quota", {}).get("alert")),
            }
        )
        if snapshot is not None:
            state["quota"] = snapshot.get("quota")
            state["data_sync"] = {
                "dir": str(Path(data_dir).expanduser().resolve()),
                "snapshot": snapshot.get("snapshot"),
                "status": snapshot.get("status"),
                "files": snapshot.get("files"),
                "uploaded_files": snapshot.get("uploaded_files"),
                "reused_files": snapshot.get("reused_files"),
                "uploaded_bytes": snapshot.get("uploaded_bytes"),
                "total_bytes": snapshot.get("total_bytes"),
                "unique_bytes": snapshot.get("unique_bytes"),
                "snapshot_count": snapshot.get("snapshot_count"),
                "at": _now_iso(),
            }
        try:
            save_cache(cache_file, cache_dirs)
        except OSError as exc:
            # 索引缓存写失败只影响下次扫描速度，不能让已成功的同步变失败。
            state["cache_degraded"] = True
            state["cache_error"] = _scrub(str(exc))[:300]
            result["cache_degraded"] = True
        result.update(
            status=snapshot.get("status") if snapshot else "ok",
            vault_backup=backup.get("status"),
            latest_snapshot=state.get("latest_snapshot"),
        )
        if snapshot is not None:
            result["data"] = snapshot
            result["quota"] = snapshot.get("quota")
            result["alert"] = bool(snapshot.get("quota", {}).get("alert"))
    except QuotaAlert as exc:
        state.update(
            {
                "version": STATE_VERSION,
                "last_sync_at": _now_iso(),
                "last_trigger": trigger,
                "result": "quota_alert",
                "last_error": _scrub(str(exc))[:300],
                "alert": True,
                "quota": exc.quota,
                "consecutive_failures": failures,
                "next_retry_at": 0,
            }
        )
        write_state(state_file, state, sleep=sleep)
        result.update(status="quota_alert", error=_scrub(str(exc))[:300], quota=exc.quota)
        return {"result": result, "state": state, "state_file": str(state_file)}
    except Exception as exc:  # noqa: BLE001 — 任何失败都要落状态并退避
        failures += 1
        error_class = vault_backup.classify_backup_error(exc)
        permanent = error_class == vault_backup.PERMANENT
        backoff = 0.0 if permanent else sch.backoff_seconds(failures)
        error = _scrub(f"{type(exc).__name__}: {exc}")[:300]
        state.update(
            {
                "version": STATE_VERSION,
                "last_sync_at": _now_iso(),
                "last_trigger": trigger,
                "result": "degraded",
                "status": "degraded",
                "degraded": True,
                "fail_open": True,
                "error_class": error_class,
                "consecutive_failures": failures,
                "last_error": error,
                "next_retry_at": (now + backoff) if not permanent else 0,
                "alert": permanent,
                "degraded_at": _now_iso(),
            }
        )
        result.update(
            status="fail",
            degraded=True,
            fail_open=True,
            error_class=error_class,
            error=error,
            backoff_s=backoff,
        )
    state_ok = write_state(state_file, state, sleep=sleep)
    if not state_ok:
        result["state_degraded"] = True
    return {"result": result, "state": state, "state_file": str(state_file)}


# ── CLI ─────────────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Drive 存储调度层（T1/T2/T5，快照 + 去重 + 恢复）")
    ap.add_argument("--vault", default=None, help="vault.json 路径（默认 cred 默认）")
    ap.add_argument("--config", default=None, help="rclone 配置文件（0600）")
    ap.add_argument("--rclone", default=config.rclone_bin())
    ap.add_argument("--state-file", default=None, help=f"默认 {default_state_path()}")
    ap.add_argument("--cache-file", default=None, help=f"默认 {default_cache_path()}")
    ap.add_argument("--backup-remote", default=None, help="vault 备份远端")
    ap.add_argument("--data-remote", default=DEFAULT_DATA_REMOTE, help="数据快照远端根")
    ap.add_argument("--data-dir", default=None, help="要快照的本地目录（Phase 2）")
    ap.add_argument(
        "--include", action="append", default=None, help="只同步匹配的 glob（可重复，相对路径）"
    )
    ap.add_argument(
        "--exclude", action="append", default=None, help="额外排除的 glob（可重复，叠加默认）"
    )
    ap.add_argument("--allow-over-quota", action="store_true", help="投影超 5 GiB 仍写入")
    ap.add_argument("--quota-remote", default="gdrive:", help="rclone about 的远端")
    ap.add_argument("--timeout", type=float, default=RCLONE_TIMEOUT_S)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_once = sub.add_parser("once", help="执行一次同步")
    p_once.add_argument(
        "--trigger", default="t5", choices=("t1", "t2", "t5"), help="触发来源（默认 t5 手动）"
    )
    p_once.add_argument("--dry-run", action="store_true", help="只评估流量/配额，不写远端")

    p_status = sub.add_parser("status", help="显示上次同步状态")
    p_status.add_argument("--json", action="store_true")

    p_gc = sub.add_parser("gc", help="按保留份数清理旧快照（不删 latest）")
    p_gc.add_argument("--keep", type=int, default=KEEP_SNAPSHOTS)
    p_gc.add_argument("--prune-blobs", action="store_true", help="同时清理无引用的 blob")

    sub.add_parser("quota", help="显示 Drive 配额（rclone about）")
    sub.add_parser("snapshots", help="列出快照与 latest 指针")

    p_restore = sub.add_parser("restore", help="从 Drive 拉回快照并逐个校验 sha256")
    p_restore.add_argument("--snapshot", default=None, help="快照名（默认 latest 指向的）")
    p_restore.add_argument("--to", default=None, help="恢复目标目录（省略=只校验不落盘）")
    p_restore.add_argument("--no-verify", action="store_true", help="不校验 sha256（不推荐）")

    p_verify = sub.add_parser("verify", help="只校验快照，不写文件")
    p_verify.add_argument("--snapshot", default=None, help="快照名（默认 latest 指向的）")

    args = ap.parse_args(argv)
    try:
        if args.cmd == "once":
            excludes = list(DEFAULT_EXCLUDES) + list(args.exclude or [])
            out = sync_once(
                trigger=args.trigger,
                vault_path=args.vault,
                data_dir=args.data_dir,
                backup_remote=args.backup_remote,
                data_remote=args.data_remote,
                rclone_bin=args.rclone,
                config_path=args.config,
                state_path=args.state_file,
                cache_path=args.cache_file,
                includes=args.include,
                excludes=excludes if (args.data_dir or args.exclude) else None,
                allow_over_quota=args.allow_over_quota,
                quota_remote=args.quota_remote,
                dry_run=args.dry_run,
                timeout=args.timeout,
            )
            print(json.dumps(out["result"], indent=2, ensure_ascii=False))
            if out["result"].get("degraded") or out["result"].get("fail_open"):
                return 0
            status = out["result"].get("status")
            if status in ("ok", "backoff", "unchanged", "dry-run"):
                return 0
            return 4 if status == "quota_alert" else 3

        if args.cmd == "status":
            state = read_state(args.state_file)
            print(json.dumps(state, indent=2, ensure_ascii=False))
            return 0

        if args.cmd == "gc":
            rc = vault_backup.Rclone(args.rclone, config=args.config, timeout=args.timeout)
            removed = gc_snapshots(rc, args.data_remote, keep=args.keep)
            print(
                f"清理了 {len(removed)} 个旧快照" + (f"：{', '.join(removed)}" if removed else "")
            )
            if args.prune_blobs:
                pruned = prune_blobs(rc, args.data_remote)
                print(f"清理了 {len(pruned)} 个无引用 blob")
            return 0

        if args.cmd == "quota":
            rc = vault_backup.Rclone(args.rclone, config=args.config, timeout=args.timeout)
            sizes = quota(rc, args.quota_remote)
            print(json.dumps(sizes, indent=2, ensure_ascii=False))
            if quota_needs_object_storage(sizes):
                print("提示：已用超过 5 GiB，评估对象存储。", file=sys.stderr)
            return 0

        if args.cmd == "snapshots":
            rc = vault_backup.Rclone(args.rclone, config=args.config, timeout=args.timeout)
            latest = read_latest(rc, args.data_remote)
            out = {"snapshots": list_snapshots(rc, args.data_remote), "latest": latest}
            print(json.dumps(out, indent=2, ensure_ascii=False))
            return 0

        if args.cmd == "restore":
            rc = vault_backup.Rclone(args.rclone, config=args.config, timeout=args.timeout)
            out = restore_snapshot(
                rc,
                args.data_remote,
                args.snapshot,
                args.to,
                verify=not args.no_verify,
            )
            print(json.dumps(out, indent=2, ensure_ascii=False))
            return 0 if out["ok"] else 2

        if args.cmd == "verify":
            rc = vault_backup.Rclone(args.rclone, config=args.config, timeout=args.timeout)
            out = verify_snapshot(rc, args.data_remote, args.snapshot)
            print(json.dumps(out, indent=2, ensure_ascii=False))
            return 0 if out["ok"] else 2
    except (vault_backup.BackupError, vault_backup.VaultError, SyncError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
