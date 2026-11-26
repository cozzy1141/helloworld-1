#!/usr/bin/env python3
"""Drive 存储调度层骨架（Phase 1，**不与租约轮转联动**）。

设计修订版（见 docs/drive-credentials-and-scheduler-design-20261126.md §4）把重心
放在「数据怎么存在 Drive 上」，而不是去追轮转事件。控制面本地始终是真源，Drive
只是异地副本；轮转丢数据由存储模型本身兜底。

本模块只做三件触发器：

* **T1 定时**：每 30 分钟跑一次 vault 备份（数据同步是 Phase 2 才接，留 `data_dir`）。
* **T2 里程碑**：爬取 / 回测完成时由调用方直接 `sync_once(trigger="t2")`。
* **T5 手动**：管理页面 / CLI 手动触发。

存储布局（crypt 远端之下的 `data/` 目录）：

    data/snapshots/<YYYYMMDDTHHMMSSZ>-<rand>/   # 每个快照一个目录，只追加
        <原样文件…>                             # parquet / jsonl 等
        manifest.json                           # 自描述：路径/字节/sha256/行数
    data/latest.json                            # 只由控制面原子更新

`latest.json` 是「发布」的最后一步，必须先写临时文件再 rename；读取方只认
latest.json 指到的快照，不直接扫目录。GC 保留最近 N 个快照，但永不删 latest
指向的那一个。

复用 `vault_backup.py` 的 `Rclone` 与状态文件格式，复用 `scheduler.py` 的
`backoff_seconds`；不重复造轮子，也不碰 `scheduler.py` / `rotation_controller.py`。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import config  # noqa: E402
import scheduler as sch  # noqa: E402
import vault_backup  # noqa: E402

STATE_VERSION = 1
SYNC_STATE_NAME = "drive-sync.json"
DEFAULT_DATA_REMOTE = "colab-lab-backup:data"
#: T1 间隔：与 cron 保持一致（每 30 分钟）。这里只作为文档/常量，不内建线程。
T1_INTERVAL_S = 30 * 60
#: 保留最近多少个快照。GC 永远跳过 latest.json 指向的那一个。
KEEP_SNAPSHOTS = 7
#: Drive 用量评估阈值：到 5 GiB 就该考虑对象存储（设计 §4 配额一节）。
QUOTA_EVAL_BYTES = 5 * 1024**3
RCLONE_TIMEOUT_S = vault_backup.RCLONE_TIMEOUT_S
_TEXT_SUFFIXES = {".jsonl", ".ndjson", ".json", ".csv", ".tsv", ".txt", ".log"}

_SECRET_RE = re.compile(r"(ya\d+\.[A-Za-z0-9_\-]{10})[A-Za-z0-9_\-]{6,}")


class SyncError(Exception):
    """快照 / 读取 / 发布失败。"""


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


# ── manifest ────────────────────────────────────────────────────────────────


def _hash_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _count_lines(path: Path) -> int | None:
    """按行数统计文本文件；二进制（parquet 等）返回 None。"""
    if path.suffix.lower() not in _TEXT_SUFFIXES:
        return None
    lines = 0
    tail = b""
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            lines += chunk.count(b"\n")
            tail = chunk[-1:]
    if tail and tail != b"\n":
        lines += 1
    return lines


def build_manifest(
    snapshot: str, entries: list[dict[str, Any]], extra: dict[str, Any] | None = None
) -> dict[str, Any]:
    manifest: dict[str, Any] = {
        "version": 1,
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


def _iter_files(local_dir: Path):
    for path in sorted(local_dir.rglob("*")):
        if path.is_file() and not path.is_symlink():
            yield path, path.relative_to(local_dir).as_posix()


def _write_temp_0600(data: bytes) -> Path:
    fd, name = tempfile.mkstemp(prefix="colab-lab-snap-", suffix=".json")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    return Path(name)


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


def snapshot_from_dir(
    rc: vault_backup.Rclone,
    data_remote: str,
    local_dir: str | Path,
    *,
    stamp: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """把一个本地目录写成 Drive 快照：文件 → manifest → latest（只追加）。"""
    local = Path(local_dir)
    if not local.is_dir():
        raise SyncError(f"快照源不是目录：{local}")
    stamp = stamp or snapshot_stamp()
    snap_dir = join_remote(data_remote, "snapshots", stamp)
    entries: list[dict[str, Any]] = []
    for path, rel in _iter_files(local):
        digest, size = _hash_file(path)
        rc.copyto(str(path), join_remote(snap_dir, rel))
        entries.append({"path": rel, "bytes": size, "sha256": digest, "lines": _count_lines(path)})
    manifest = build_manifest(stamp, entries, extra)
    data = json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")
    tmp = _write_temp_0600(data)
    try:
        rc.copyto(str(tmp), join_remote(snap_dir, "manifest.json"))
    finally:
        tmp.unlink(missing_ok=True)
    sha = manifest_sha256(manifest)
    published = publish_latest(rc, data_remote, stamp, sha)
    return {
        "snapshot": stamp,
        "manifest_sha256": sha,
        "files": len(entries),
        "total_bytes": manifest["total_bytes"],
        "latest": published,
    }


# ── GC / 配额 ───────────────────────────────────────────────────────────────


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


def quota(rc: vault_backup.Rclone, remote: str = "gdrive:") -> dict[str, int]:
    cp = rc.run("about", remote)
    return vault_backup.parse_about(cp.stdout or "")


def quota_needs_object_storage(sizes: dict[str, int]) -> bool:
    return int(sizes.get("used") or 0) >= QUOTA_EVAL_BYTES


# ── 状态 ────────────────────────────────────────────────────────────────────


def default_state_path() -> Path:
    return config.state_dir() / SYNC_STATE_NAME


def read_state(path: str | Path | None = None) -> dict[str, Any]:
    return vault_backup._read_state(Path(path or default_state_path()).expanduser())


def write_state(path: str | Path | None, value: dict[str, Any]) -> None:
    vault_backup._write_state(Path(path or default_state_path()).expanduser(), value)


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
    timeout: float = RCLONE_TIMEOUT_S,
) -> dict[str, Any]:
    """执行一次同步并落状态文件。

    T1 在退避窗口内直接跳过；T2/T5 是显式调用，不受退避阻止（手动重试必须能生效）。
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
    try:
        backup = vault_backup.backup(
            vault_path,
            remote=backup_remote or config.backup_remote(),
            rclone=bin_path,
            config=config_path,
            runner=runner,
            timeout=timeout,
        )
        snapshot = None
        if data_dir:
            rc = vault_backup.Rclone(bin_path, config=config_path, runner=runner, timeout=timeout)
            snapshot = snapshot_from_dir(rc, data_remote, data_dir)
        state.update(
            {
                "version": STATE_VERSION,
                "last_sync_at": _now_iso(),
                "last_trigger": trigger,
                "result": "ok",
                "consecutive_failures": 0,
                "last_error": "",
                "next_retry_at": 0,
                "vault_backup": {
                    "status": backup.get("status"),
                    "sha256": backup.get("sha256"),
                    "remote_file": backup.get("remote_file"),
                },
                "latest_snapshot": (snapshot or {}).get("snapshot"),
            }
        )
        result.update(
            status="ok",
            vault_backup=backup.get("status"),
            latest_snapshot=state.get("latest_snapshot"),
        )
    except Exception as exc:  # noqa: BLE001 — 任何失败都要落状态并退避
        failures += 1
        backoff = sch.backoff_seconds(failures)
        error = _scrub(f"{type(exc).__name__}: {exc}")[:300]
        state.update(
            {
                "version": STATE_VERSION,
                "last_sync_at": _now_iso(),
                "last_trigger": trigger,
                "result": "fail",
                "consecutive_failures": failures,
                "last_error": error,
                "next_retry_at": now + backoff,
            }
        )
        result.update(status="fail", error=error, backoff_s=backoff)
    write_state(state_file, state)
    return {"result": result, "state": state, "state_file": str(state_file)}


# ── CLI ─────────────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Drive 存储调度层（T1/T2/T5，快照 + latest）")
    ap.add_argument("--vault", default=None, help="vault.json 路径（默认 cred 默认）")
    ap.add_argument("--config", default=None, help="rclone 配置文件（0600）")
    ap.add_argument("--rclone", default=config.rclone_bin())
    ap.add_argument("--state-file", default=None, help=f"默认 {default_state_path()}")
    ap.add_argument("--backup-remote", default=None, help="vault 备份远端")
    ap.add_argument("--data-remote", default=DEFAULT_DATA_REMOTE, help="数据快照远端根")
    ap.add_argument("--data-dir", default=None, help="要快照的本地目录（Phase 2）")
    ap.add_argument("--timeout", type=float, default=RCLONE_TIMEOUT_S)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_once = sub.add_parser("once", help="执行一次同步")
    p_once.add_argument(
        "--trigger", default="t5", choices=("t1", "t2", "t5"), help="触发来源（默认 t5 手动）"
    )

    p_status = sub.add_parser("status", help="显示上次同步状态")
    p_status.add_argument("--json", action="store_true")

    p_gc = sub.add_parser("gc", help="按保留份数清理旧快照（不删 latest）")
    p_gc.add_argument("--keep", type=int, default=KEEP_SNAPSHOTS)

    sub.add_parser("quota", help="显示 Drive 配额（rclone about gdrive:）")

    args = ap.parse_args(argv)
    try:
        if args.cmd == "once":
            out = sync_once(
                trigger=args.trigger,
                vault_path=args.vault,
                data_dir=args.data_dir,
                backup_remote=args.backup_remote,
                data_remote=args.data_remote,
                rclone_bin=args.rclone,
                config_path=args.config,
                state_path=args.state_file,
                timeout=args.timeout,
            )
            print(json.dumps(out["result"], indent=2, ensure_ascii=False))
            return 0 if out["result"].get("status") in ("ok", "backoff") else 3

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
            return 0

        if args.cmd == "quota":
            rc = vault_backup.Rclone(args.rclone, config=args.config, timeout=args.timeout)
            sizes = quota(rc, "gdrive:")
            print(json.dumps(sizes, indent=2, ensure_ascii=False))
            if quota_needs_object_storage(sizes):
                print("提示：已用超过 5 GiB，评估对象存储。", file=sys.stderr)
            return 0
    except (vault_backup.BackupError, vault_backup.VaultError, SyncError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
