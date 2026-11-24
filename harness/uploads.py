#!/usr/bin/env python3
"""上传代码的落盘存储。**只用标准库**。

设计约束（和计划一致）：

* 落盘路径永远由服务端生成：`<root>/<12hex>/source.py`，原始文件名只进 `meta.json`；
  因此不存在用文件名拼接路径的入口。
* 目录 0700、文件 0600；写入走临时文件 + `os.replace` + `fsync`，崩在中途不会留半个文件。
* 只接受 `.py`、UTF-8、无 NUL；单文件上限由调用方传入（默认 128 KiB）。
* 预算 / TTL 的 GC 只在这里做，调用方负责把“仍被未结束任务引用”的 id 放进 `keep_ids`。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import threading
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import config

MAX_UPLOAD_BYTES = 128 * 1024
MAX_UPLOAD_BYTES_HARD = 1024 * 1024
ALLOWED_UPLOAD_EXTS = {".py"}
UPLOAD_ID_RE = re.compile(r"^[0-9a-f]{12}$")
UPLOAD_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
DEFAULT_ROOT = config.config_dir() / "uploads"


class UploadError(ValueError):
    """带机器码的上传校验错误，HTTP 层直接映射成 400。"""

    def __init__(self, message: str, error_code: str = "bad_request") -> None:
        super().__init__(message)
        self.error_code = error_code


def validate_filename(name: Any) -> str:
    """只接受一个干净的文件名；路径分隔符 / 点开头 / 超长 / 非 .py 全部拒绝。"""
    if not isinstance(name, str) or not name:
        raise UploadError("文件名不能为空", "invalid_filename")
    if len(name) > 64:
        raise UploadError("文件名最长 64 个字符", "invalid_filename")
    if name != os.path.basename(name) or any(ch in name for ch in ("/", "\\", ":", "\x00")):
        raise UploadError("文件名不能包含路径分隔符或冒号", "invalid_filename")
    if name.startswith("."):
        raise UploadError("文件名不能以点开头", "invalid_filename")
    if not UPLOAD_NAME_RE.fullmatch(name):
        raise UploadError("文件名只允许字母、数字、点、下划线和短横线", "invalid_filename")
    if Path(name).suffix.lower() not in ALLOWED_UPLOAD_EXTS:
        allowed = ", ".join(sorted(ALLOWED_UPLOAD_EXTS))
        raise UploadError(f"只允许上传 {allowed} 文件", "invalid_ext")
    return name


def _write_private(path: Path, data: bytes) -> None:
    """原子写一个 0600 文件；父目录必须是 0700。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    tmp = path.with_name(f".{path.name}.tmp{os.getpid()}-{threading.get_ident()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


class UploadStore:
    def __init__(self, root: str | Path | None = None) -> None:
        self.root = Path(root) if root is not None else DEFAULT_ROOT
        self.root.mkdir(parents=True, exist_ok=True)
        os.chmod(self.root, 0o700)

    def _dir(self, upload_id: str) -> Path:
        if not isinstance(upload_id, str) or not UPLOAD_ID_RE.fullmatch(upload_id):
            raise UploadError("上传 id 不合法", "invalid_upload_id")
        return self.root / upload_id

    def path_for(self, upload_id: str) -> Path:
        return self._dir(upload_id) / "source.py"

    def _meta_path(self, upload_id: str) -> Path:
        return self._dir(upload_id) / "meta.json"

    def get(self, upload_id: str) -> dict[str, Any] | None:
        try:
            path = self._meta_path(upload_id)
        except UploadError:
            return None
        try:
            meta = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(meta, dict) or meta.get("id") != upload_id:
            return None
        return meta

    def read_source(self, upload_id: str) -> str | None:
        try:
            path = self.path_for(upload_id)
        except UploadError:
            return None
        try:
            return path.read_text()
        except OSError:
            return None

    def save(
        self, filename: str, text: str, *, max_bytes: int = MAX_UPLOAD_BYTES
    ) -> dict[str, Any]:
        name = validate_filename(filename)
        if not isinstance(text, str):
            raise UploadError("code 必须是字符串", "bad_request")
        if "\x00" in text:
            raise UploadError("代码不能包含 NUL 字节", "empty_source")
        raw = text.encode("utf-8")
        if not text.strip():
            raise UploadError("代码不能为空", "empty_source")
        if len(raw) > max_bytes:
            raise UploadError(f"代码超过上限 {max_bytes} 字节", "upload_too_large")

        for _ in range(8):
            upload_id = secrets.token_hex(6)
            target = self._dir(upload_id)
            if not target.exists():
                break
        else:  # pragma: no cover - 12 hex 碰撞概率可以忽略
            raise UploadError("无法生成上传 id，请重试", "bad_request")

        meta = {
            "id": upload_id,
            "filename": name,
            "size": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
            "created": time.time(),
            "expires": None,
        }
        try:
            _write_private(self.path_for(upload_id), raw)
            _write_private(
                self._meta_path(upload_id), json.dumps(meta, ensure_ascii=False, indent=2).encode()
            )
        except Exception:
            # 半写成的目录没有 meta.json，list/gc 看不见；直接清掉。
            shutil.rmtree(target, ignore_errors=True)
            raise
        return meta

    def list(self, limit: int = 50) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        try:
            children = list(self.root.iterdir())
        except OSError:
            return []
        for child in children:
            if not child.is_dir() or not UPLOAD_ID_RE.fullmatch(child.name):
                continue
            meta = self.get(child.name)
            if meta:
                rows.append(meta)
        rows.sort(key=lambda m: m.get("created", 0), reverse=True)
        return rows[:limit]

    def used_bytes(self) -> int:
        return sum(int(m.get("size") or 0) for m in self.list(limit=10_000))

    def delete(self, upload_id: str) -> bool:
        target = self._dir(upload_id)
        if not target.exists():
            return False
        shutil.rmtree(target)
        return True

    def gc(
        self,
        budget_bytes: int | None = None,
        ttl_days: float | None = None,
        *,
        keep_ids: Iterable[str] = (),
        now: float | None = None,
    ) -> int:
        """按 TTL 与预算剪最旧的上传；`keep_ids` 里的永不删除。返回删除数量。"""
        now = time.time() if now is None else now
        keep = set(keep_ids)
        removed = 0
        rows = sorted(self.list(limit=10_000), key=lambda m: m.get("created", 0))

        if ttl_days is not None:
            cutoff = now - float(ttl_days) * 86400
            for meta in list(rows):
                uid = meta.get("id")
                if uid in keep or not uid:
                    continue
                if float(meta.get("created") or 0) < cutoff:
                    self.delete(uid)
                    rows.remove(meta)
                    removed += 1

        if budget_bytes is not None:
            used = sum(int(m.get("size") or 0) for m in rows)
            for meta in list(rows):
                if used <= budget_bytes:
                    break
                uid = meta.get("id")
                if uid in keep or not uid:
                    continue
                self.delete(uid)
                rows.remove(meta)
                used -= int(meta.get("size") or 0)
                removed += 1
        return removed

    @staticmethod
    def referenced(upload_id: str, jobs: Iterable[dict[str, Any]]) -> bool:
        for job in jobs:
            if job.get("status") not in {"queued", "running", "cancelling"}:
                continue
            source = job.get("source") or {}
            if source.get("kind") == "upload" and source.get("upload_id") == upload_id:
                return True
        return False
