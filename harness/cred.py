#!/usr/bin/env python3
"""极简凭证库：一个密钥、一个文件、AES-256-GCM 逐条加密。

设计取向是「够用且不容易自伤」，不是「企业级」：

* **逐条加密**：每个条目独立 nonce，AAD 绑定条目名 —— 把 A 的密文改名为 B 会解密失败。
* **两种密钥来源**：
    - 默认 keyfile（`~/.config/colab-lab/master.key`，32 字节随机，0600）：
      防的是「文件被误传/git 被提交/日志被打包」，不防能读你家目录的 root。
    - 口令模式（`COLAB_LAB_PASS` 环境变量 → scrypt）：连密钥文件都不落盘，
      代价是每次都要提供口令，没法无人值守。
* **不发明密码学**：KDF 用 `hashlib.scrypt`，AEAD 用 `cryptography` 的 AESGCM。

用法::

    python3 cred.py init
    python3 cred.py put colab/oauth --from-file ~/.config/colab-exec/token.json
    python3 cred.py get colab/oauth --field token
    python3 cred.py list
    python3 cred.py doctor
    python3 cred.py rotate

异地备份/恢复见 ``harness/vault_backup.py``（rclone；只上传 vault.json 的密文，
master.key 永不上云）。
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import hashlib
import json
import os
import stat
import sys
import threading
import time
from pathlib import Path
from typing import Any

_HARNESS_DIR = Path(__file__).resolve().parent
if str(_HARNESS_DIR) not in sys.path:
    sys.path.insert(0, str(_HARNESS_DIR))

import config
import cred_db
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

try:  # Linux 控制面有 fcntl；Windows 上退化为纯线程锁
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]

VERSION = 1
CONFIG_DIR = config.config_dir()
VAULT_PATH = CONFIG_DIR / "vault.json"
KEY_PATH = CONFIG_DIR / "master.key"
PASS_ENV = "COLAB_LAB_PASS"
SCRYPT_PARAMS = {"n": 2**14, "r": 8, "p": 1}
#: colab-exec 自己的明文缓存；导入后建议删掉，doctor 会提醒
LEGACY_TOKEN = Path.home() / ".config" / "colab-exec" / "token.json"

_VAULT_LOCKS: dict[str, threading.RLock] = {}
_VAULT_LOCKS_GUARD = threading.Lock()


def _lock_for(path: Path) -> threading.RLock:
    """同一个仓库文件在进程内共享一把锁；Vault 可能被不同模块各自实例化。"""
    key = str(path.resolve())
    with _VAULT_LOCKS_GUARD:
        lock = _VAULT_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _VAULT_LOCKS[key] = lock
        return lock


class VaultError(Exception):
    """密钥不对、密文被改、条目不存在，都抛这个。"""


# ── 基础工具 ────────────────────────────────────────────────────────────────


def _b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def _b64d(text: str) -> bytes:
    return base64.b64decode(text.encode())


def _mode(path: Path) -> str:
    return oct(stat.S_IMODE(path.stat().st_mode))


def _write_secure(path: Path, data: bytes) -> None:
    """原子写 + 0600。先写同目录临时文件再 replace，避免中途崩溃留下半个仓库。"""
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
    finally:
        tmp.unlink(missing_ok=True)


def _aad(name: str) -> bytes:
    """AAD 把密文绑到「文件名 + 格式版本」，改名/换版本都会解不开。"""
    return f"colab-lab/v{VERSION}/{name}".encode()


# ── 密钥 ────────────────────────────────────────────────────────────────────


def _key_id(key: bytes) -> str:
    return hashlib.sha256(key).hexdigest()[:16]


def _read_keyfile(path: Path) -> bytes:
    if not path.exists():
        raise VaultError(f"密钥文件不存在：{path}（先跑 `cred.py init`）")
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        raise VaultError(f"密钥文件权限过宽：{_mode(path)}，应为 0600。修：chmod 600 {path}")
    key = path.read_bytes()
    if len(key) != 32:
        raise VaultError(f"密钥文件长度异常：{len(key)} 字节（应为 32）")
    return key


def _derive_from_passphrase(salt: bytes, params: dict[str, int]) -> bytes:
    phrase = os.environ.get(PASS_ENV)
    if not phrase:
        raise VaultError(f"这个仓库是口令模式，需要环境变量 {PASS_ENV}")
    return hashlib.scrypt(
        phrase.encode(), salt=salt, n=params["n"], r=params["r"], p=params["p"], dklen=32
    )


class Vault:
    """一个文件一个密钥；条目名建议用 `域/用途` 形式（如 `colab/oauth`）。"""

    def __init__(
        self,
        path: Path | None = None,
        key_path: Path | None = None,
        *,
        db_path: Path | None = None,
        cred_key_file: Path | None = None,
    ) -> None:
        self.path = Path(path or VAULT_PATH)
        self.key_path = Path(key_path or KEY_PATH)
        self._db_path_override = Path(db_path) if db_path is not None else None
        self._cred_key_override = Path(cred_key_file) if cred_key_file is not None else None
        self._lock = _lock_for(self.path)
        # H1: unified DB 是 mirror；写失败时 vault 为准，记录降级态并异步重试。
        self._mirror_state_path = self.path.parent / "cred-mirror.json"
        self._mirror_failures = 0
        self._mirror_alert_threshold = 3
        self._mirror_retry_pending: list[dict[str, Any]] = []
        self._mirror_retry_lock = threading.Lock()

    # —— 统一凭证库（bridge.db cred_secrets）双读配置 ——

    def _db_path(self) -> Path:
        return self._db_path_override or config.cred_db_path()

    def _cred_key_path(self) -> Path:
        return self._cred_key_override or config.cred_key_file()

    def _cred_source(self) -> str:
        return config.cred_source()

    def _log_read(
        self,
        name: str,
        decision: str,
        code: str,
        result: str,
        reason: str = "",
        source: str = "db",
    ) -> None:
        cred_db.log_event(
            self._db_path(),
            "cred.read",
            entry=name,
            decision=decision,
            code=code,
            result=result,
            reason=reason,
            detail=f"source={source} code={code}",
            metadata={
                "source": source,
                "fallback": code != "source_db" and code != "source_vault_escape",
                "reason": reason,
            },
        )

    @contextlib.contextmanager
    def _file_lock(self):
        """跨进程写互斥（admin 与 cred.py CLI 同时操作时用）。"""
        if fcntl is None:
            yield
            return
        lock_path = self.path.with_name(self.path.name + ".lock")
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    # —— 生命周期 ——

    @classmethod
    def init(cls, path: Path | None = None, key_path: Path | None = None) -> Vault:
        v = cls(path, key_path)
        if os.environ.get(PASS_ENV):
            pass  # 口令模式：没有密钥文件，直接建空仓库
        elif not v.key_path.exists():
            _write_secure(v.key_path, os.urandom(32))
        if not v.path.exists():
            if os.environ.get(PASS_ENV):
                salt = os.urandom(16)
                kdf = {"algo": "scrypt", "salt": _b64e(salt), **SCRYPT_PARAMS}
            else:
                key = _read_keyfile(v.key_path)
                kdf = {"algo": "keyfile", "key_id": _key_id(key)}
            v._save({"version": VERSION, "kdf": kdf, "entries": {}})
        return v

    # —— 内部：读写文件 / 取密钥 ——

    def _load(self) -> dict[str, Any]:
        if not self.path.exists():
            raise VaultError(f"仓库不存在：{self.path}（先跑 `cred.py init`）")
        doc = json.loads(self.path.read_text())
        if doc.get("version") != VERSION:
            raise VaultError(f"不支持的仓库版本：{doc.get('version')}")
        return doc

    def _save(self, doc: dict[str, Any]) -> None:
        _write_secure(self.path, json.dumps(doc, indent=2, ensure_ascii=False).encode())

    def _key(self, doc: dict[str, Any]) -> bytes:
        kdf = doc["kdf"]
        if kdf["algo"] == "keyfile":
            key = _read_keyfile(self.key_path)
            if kdf.get("key_id") != _key_id(key):
                raise VaultError(
                    "密钥文件与仓库不匹配（换过密钥？改用 `cred.py rotate` 而不是直接删密钥）"
                )
            return key
        if kdf["algo"] == "scrypt":
            return _derive_from_passphrase(_b64d(kdf["salt"]), {k: kdf[k] for k in ("n", "r", "p")})
        raise VaultError(f"未知 KDF：{kdf['algo']}")

    # —— 条目操作（旧 vault.json 源） ——

    def _vault_put(self, name: str, payload: Any, meta: dict[str, str] | None = None) -> None:
        # load-modify-save 必须在一个临界区里；否则两个并发 put 会互相覆盖。
        with self._lock, self._file_lock():
            doc = self._load()
            key = self._key(doc)
            nonce = os.urandom(12)
            ct = AESGCM(key).encrypt(
                nonce, json.dumps(payload, ensure_ascii=False).encode(), _aad(name)
            )
            doc["entries"][name] = {
                "nonce": _b64e(nonce),
                "ct": _b64e(ct),
                "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "meta": meta or {},
            }
            self._save(doc)

    def _vault_get(self, name: str) -> Any:
        doc = self._load()
        entry = doc["entries"].get(name)
        if not entry:
            raise VaultError(
                f"没有这个条目：{name}（现有：{', '.join(sorted(doc['entries'])) or '空'}）"
            )
        key = self._key(doc)
        try:
            raw = AESGCM(key).decrypt(_b64d(entry["nonce"]), _b64d(entry["ct"]), _aad(name))
        except Exception as exc:  # noqa: BLE001 — InvalidTag 之类统一归为「解不开」
            raise VaultError(f"解密失败：{name}（密钥不对或密文被改）") from exc
        return json.loads(raw)

    def _vault_meta(self, name: str) -> dict[str, Any]:
        entry = self._load()["entries"].get(name)
        return dict(entry.get("meta") or {}) if entry else {}

    def _vault_names(self) -> list[str]:
        return sorted(self._load()["entries"])

    def _vault_delete(self, name: str) -> bool:
        with self._lock, self._file_lock():
            doc = self._load()
            existed = doc["entries"].pop(name, None) is not None
            if existed:
                self._save(doc)
            return existed

    # —— 统一 DB 优先 + vault 兜底（COLAB_LAB_CRED_SOURCE=vault 为逃生开关） ——

    # —— H1: mirror (unified DB) fail-open ——

    def _mirror_state_file(self) -> Path:
        return self._mirror_state_path

    def _load_mirror_state(self) -> dict[str, Any]:
        try:
            return json.loads(self._mirror_state_path.read_text())
        except (OSError, ValueError):
            return {
                "degraded": False,
                "consecutive_failures": 0,
                "alert": False,
                "pending": 0,
                "last_error": "",
            }

    def _save_mirror_state(self, state: dict[str, Any]) -> None:
        try:
            self._mirror_state_path.parent.mkdir(parents=True, exist_ok=True)
            _write_secure(self._mirror_state_path, json.dumps(state, ensure_ascii=False).encode())
        except OSError:
            pass

    def _record_mirror_success(self) -> None:
        self._mirror_failures = 0
        self._save_mirror_state({
            "degraded": False,
            "consecutive_failures": 0,
            "alert": False,
            "pending": len(self._mirror_retry_pending),
            "last_error": "",
            "updated_at": time.time(),
        })

    def _record_mirror_failure(self, exc: Exception) -> None:
        self._mirror_failures += 1
        alert = self._mirror_failures >= self._mirror_alert_threshold
        state = {
            "degraded": True,
            "consecutive_failures": self._mirror_failures,
            "alert": alert,
            "pending": len(self._mirror_retry_pending) + 1,
            "last_error": f"{type(exc).__name__}: {str(exc)[:200]}",
            "updated_at": time.time(),
        }
        self._save_mirror_state(state)

    def mirror_status(self) -> dict[str, Any]:
        state = self._load_mirror_state()
        state.setdefault("consecutive_failures", self._mirror_failures)
        state.setdefault("pending", len(self._mirror_retry_pending))
        state.setdefault("degraded", bool(state.get("consecutive_failures")))
        state.setdefault("alert", False)
        return state

    def _schedule_mirror_retry(self, name: str, payload: Any, meta: dict[str, str] | None) -> None:
        with self._mirror_retry_lock:
            self._mirror_retry_pending.append({"name": name, "payload": payload, "meta": meta or {}})
        t = threading.Thread(target=self._mirror_retry_worker, name="cred-mirror-retry", daemon=True)
        t.start()

    def _mirror_retry_worker(self) -> None:
        # bounded async retry; never raises into caller
        for _ in range(3):
            with self._mirror_retry_lock:
                if not self._mirror_retry_pending:
                    return
                item = self._mirror_retry_pending[0]
            db_path = self._db_path()
            if not cred_db.db_available(db_path):
                time.sleep(0.1)
                continue
            try:
                cred_db.upsert_vault_entry(db_path, self._cred_key_path(), item["name"], item["payload"], item["meta"])
            except cred_db.CredDBError:
                time.sleep(0.1)
                continue
            with self._mirror_retry_lock:
                if self._mirror_retry_pending and self._mirror_retry_pending[0] is item:
                    self._mirror_retry_pending.pop(0)
            self._record_mirror_success()
            return
        # leave pending on long-term failure (alert already set)

    def put(self, name: str, payload: Any, meta: dict[str, str] | None = None) -> None:
        # H1: unified DB 是 mirror；DB 写失败不杀租约，vault 为准继续写入，
        # 记录降级计数并异步重试，长期失败置告警。
        if self._cred_source() == "db":
            db_path = self._db_path()
            if cred_db.db_available(db_path):
                try:
                    cred_db.upsert_vault_entry(
                        db_path, self._cred_key_path(), name, payload, meta or {}
                    )
                    self._record_mirror_success()
                except cred_db.CredDBError as exc:
                    self._record_mirror_failure(exc)
                    self._schedule_mirror_retry(name, payload, meta)
        self._vault_put(name, payload, meta)

    def get(self, name: str) -> Any:
        source = self._cred_source()
        db_path = self._db_path()
        if source == "vault":
            try:
                payload = self._vault_get(name)
            except VaultError:
                self._log_read(name, "deny", "source_vault_escape", "error", source="vault")
                raise
            self._log_read(name, "allow", "source_vault_escape", "ok", source="vault")
            return payload

        if not db_path.is_file():
            try:
                payload = self._vault_get(name)
            except VaultError:
                self._log_read(
                    name, "deny", "source_vault_fallback", "error", "db_missing"
                )
                raise
            self._log_read(
                name, "allow", "source_vault_fallback", "ok", "db_missing"
            )
            return payload

        try:
            entry = cred_db.read_entry(db_path, self._cred_key_path(), name)
        except cred_db.CredDBError as exc:
            try:
                payload = self._vault_get(name)
            except VaultError:
                self._log_read(
                    name, "deny", "db_error_fallback", "error", exc.code
                )
                raise
            self._log_read(name, "allow", "db_error_fallback", "ok", exc.code)
            return payload

        if entry is not None:
            self._log_read(name, "allow", "source_db", "ok")
            return entry["payload"]

        try:
            payload = self._vault_get(name)
        except VaultError:
            self._log_read(
                name, "deny", "not_found", "error", "missing_db_and_vault"
            )
            raise
        self._log_read(name, "allow", "source_vault_fallback", "ok", "missing_db")
        return payload

    def meta(self, name: str) -> dict[str, Any]:
        """条目元数据（不含秘密）。DB 优先，vault 兜底；不存在时返回空字典。"""
        if self._cred_source() == "db":
            db_path = self._db_path()
            if db_path.is_file():
                try:
                    entry = cred_db.read_entry(db_path, self._cred_key_path(), name)
                except cred_db.CredDBError:
                    entry = None
                if entry is not None:
                    return dict(entry["meta"])
        return self._vault_meta(name)

    def names(self) -> list[str]:
        if self._cred_source() == "vault":
            return self._vault_names()
        vault_names: list[str] | None
        vault_error: VaultError | None = None
        try:
            vault_names = self._vault_names()
        except VaultError as exc:
            vault_names = None
            vault_error = exc
        db_names: list[str] = []
        db_path = self._db_path()
        if db_path.is_file():
            try:
                db_names = cred_db.list_names(db_path)
            except cred_db.CredDBError:
                db_names = []
        if vault_names is None and not db_names:
            assert vault_error is not None
            raise vault_error
        return sorted(set(db_names) | set(vault_names or []))

    def delete(self, name: str) -> bool:
        db_deleted = False
        if self._cred_source() == "db":
            db_path = self._db_path()
            if cred_db.db_available(db_path):
                try:
                    db_deleted = cred_db.delete_entry(db_path, name)
                    self._record_mirror_success()
                except cred_db.CredDBError as exc:
                    self._record_mirror_failure(exc)
                    db_deleted = False
        vault_deleted = self._vault_delete(name)
        return db_deleted or vault_deleted

    def rotate(self) -> int:
        """换新密钥重加密全部条目，返回条目数。口令模式会换新 salt。

        旋转要同时改 master.key 和 vault.json，两个文件不可能原子地一起 replace。
        换密钥前先留一份 0600 的 .rotate.bak；中途崩溃时可以用备份手动恢复，
        不会因为“新 key + 旧 vault”而永久打不开。
        """
        with self._lock, self._file_lock():
            doc = self._load()
            old_key = self._key(doc)
            plain = {}
            old_entries = {}
            for name, entry in doc["entries"].items():
                try:
                    raw = AESGCM(old_key).decrypt(
                        _b64d(entry["nonce"]), _b64d(entry["ct"]), _aad(name)
                    )
                except Exception as exc:  # noqa: BLE001
                    raise VaultError(f"条目 {name} 解不开，拒绝在半个仓库上换密钥") from exc
                plain[name] = json.loads(raw)
                old_entries[name] = entry

            if os.environ.get(PASS_ENV):
                salt = os.urandom(16)
                new_doc: dict[str, Any] = {
                    "version": VERSION,
                    "kdf": {"algo": "scrypt", "salt": _b64e(salt), **SCRYPT_PARAMS},
                    "entries": {},
                }
            else:
                # 先备份旧 key/vault；旋转失败时至少可以人工回滚。
                for src, suffix in ((self.key_path, ".rotate.bak"), (self.path, ".rotate.bak")):
                    if src.exists():
                        _write_secure(src.with_name(src.name + suffix), src.read_bytes())
                _write_secure(self.key_path, os.urandom(32))
                new_doc = {
                    "version": VERSION,
                    "kdf": {"algo": "keyfile", "key_id": _key_id(_read_keyfile(self.key_path))},
                    "entries": {},
                }

            new_key = self._key(new_doc)
            for name, payload in plain.items():
                nonce = os.urandom(12)
                ct = AESGCM(new_key).encrypt(
                    nonce, json.dumps(payload, ensure_ascii=False).encode(), _aad(name)
                )
                old_meta = dict(old_entries[name].get("meta") or {})
                old_meta["rotated"] = True
                old_meta["rotated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                new_doc["entries"][name] = {
                    "nonce": _b64e(nonce),
                    "ct": _b64e(ct),
                    # 保留原 created / meta：Cloudflare account_id、账号邮箱标签
                    # 都存在 meta 里，旋转不能把它们抹掉。
                    "created": old_entries[name].get("created")
                    or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "meta": old_meta,
                }
            self._save(new_doc)
            return len(plain)

    # —— 自检 ——

    def doctor(self) -> list[dict[str, str]]:
        rows: list[dict[str, str]] = []

        def row(level: str, item: str, note: str) -> None:
            rows.append({"level": level, "item": item, "note": note})

        if self.path.parent.exists():
            mode = stat.S_IMODE(self.path.parent.stat().st_mode)
            row(
                "ok" if mode == 0o700 else "warn",
                "config_dir",
                f"{self.path.parent} 权限 {oct(mode)}",
            )
        if self.key_path.exists():
            mode = stat.S_IMODE(self.key_path.stat().st_mode)
            row(
                "ok" if mode == 0o600 else "BLOCK",
                "master_key",
                f"{self.key_path} 权限 {oct(mode)}",
            )
        else:
            row("info", "master_key", "无密钥文件（口令模式）")
        if self.path.exists():
            mode = stat.S_IMODE(self.path.stat().st_mode)
            row("ok" if mode == 0o600 else "BLOCK", "vault", f"{self.path} 权限 {oct(mode)}")
        else:
            row("warn", "vault", f"{self.path} 还不存在")
            return rows

        doc = self._load()
        row("info", "kdf", json.dumps(doc["kdf"], ensure_ascii=False))
        for name in sorted(doc["entries"]):
            try:
                self._vault_get(name)
                row("ok", f"entry:{name}", "解密通过")
            except VaultError as exc:
                row("FAIL", f"entry:{name}", str(exc)[:120])
        if LEGACY_TOKEN.exists():
            row(
                "warn",
                "legacy_plaintext",
                f"{LEGACY_TOKEN} 还在（明文 refresh_token），导入仓库后删掉它",
            )
        return rows


# ── CLI ─────────────────────────────────────────────────────────────────────


def _payload_from_args(args: argparse.Namespace) -> Any:
    if args.from_file:
        text = Path(args.from_file).expanduser().read_text()
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return {"text": text}
    if args.value is not None:
        return {"value": args.value}
    if not sys.stdin.isatty():
        text = sys.stdin.read()
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return {"text": text}
    raise SystemExit("没读到内容：用 --from-file / --value，或从 stdin 喂")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="极简凭证库（AES-256-GCM 逐条加密）")
    ap.add_argument("--vault", default=None, help=f"仓库路径（默认 {VAULT_PATH}）")
    ap.add_argument("--key-file", default=None, help=f"密钥文件（默认 {KEY_PATH}）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("init", help="生成密钥并建空仓库")

    p_put = sub.add_parser("put", help="写入/覆盖条目")
    p_put.add_argument("name")
    p_put.add_argument("--from-file")
    p_put.add_argument("--value")
    p_put.add_argument("--meta", action="append", default=[], metavar="K=V")

    p_get = sub.add_parser("get", help="读取条目")
    p_get.add_argument("name")
    p_get.add_argument("--field", help="只打印某个字段（如 token / refresh_token）")
    p_get.add_argument("--mask", action="store_true", help="遮蔽长字符串，只留首尾")

    sub.add_parser("list", help="列出条目名（不打印内容）")
    p_rm = sub.add_parser("rm", help="删除条目")
    p_rm.add_argument("name")
    sub.add_parser("rotate", help="换密钥并重加密全部条目")
    p_mat = sub.add_parser(
        "materialize-rclone", help="从 vault 的 drive/* 条目生成 rclone.conf（0600）"
    )
    p_mat.add_argument(
        "--config", default=None, help="rclone.conf 输出路径（默认 rclone 默认路径）"
    )
    p_doc = sub.add_parser("doctor", help="自检：权限、KDF、逐条解密、明文残留")
    p_doc.add_argument("--strict", action="store_true", help="出现 warn/BLOCK/FAIL 时返回非 0")
    p_imp = sub.add_parser("import-db", help="把 vault 条目加密导入统一 DB cred_secrets")
    p_imp.add_argument("--db", default=None, help="bridge.db 路径（默认跟随配置）")
    p_imp.add_argument("--cred-key-file", default=None, help="cred-broker master.key 路径")
    p_imp.add_argument("--overwrite", action="store_true", help="指纹不同时覆盖已有 DB 条目")
    p_imp.add_argument("--dry-run", action="store_true", help="只对账不写入")
    p_imp.add_argument("--json", action="store_true", help="输出 JSON 报告")

    args = ap.parse_args(argv)
    vault = Vault(args.vault, args.key_file)

    try:
        if args.cmd == "init":
            v = Vault.init(args.vault, args.key_file)
            print(f"仓库已就绪：{v.path}")
            print(f"密钥来源：{'口令 ' + PASS_ENV if os.environ.get(PASS_ENV) else v.key_path}")
            return 0

        if args.cmd == "put":
            meta = dict(m.split("=", 1) for m in args.meta)
            vault.put(args.name, _payload_from_args(args), meta)
            print(f"已写入 {args.name}")
            return 0

        if args.cmd == "get":
            payload = vault.get(args.name)
            if args.field:
                if not isinstance(payload, dict) or args.field not in payload:
                    raise SystemExit(f"条目里没有字段 {args.field}")
                payload = payload[args.field]
            if args.mask and isinstance(payload, str) and len(payload) > 16:
                print(f"{payload[:6]}…{payload[-4:]}（{len(payload)} 字符）")
            elif isinstance(payload, str):
                print(payload)
            else:
                print(json.dumps(payload, indent=2, ensure_ascii=False))
            return 0

        if args.cmd == "list":
            raw_entries: dict[str, Any] = {}
            if vault.path.exists():
                try:
                    raw_entries = vault._load().get("entries") or {}
                except VaultError:
                    raw_entries = {}
            for name in vault.names():
                entry = raw_entries.get(name) or {}
                try:
                    meta = vault.meta(name)
                except VaultError:
                    meta = entry.get("meta") or {}
                meta_json = json.dumps(meta, ensure_ascii=False)
                print(f"{name:<24} {entry.get('created', '-'):<20}  {meta_json}")
            return 0

        if args.cmd == "rm":
            print("已删除" if vault.delete(args.name) else "条目不存在")
            return 0

        if args.cmd == "rotate":
            print(f"已换密钥，重加密 {vault.rotate()} 个条目")
            return 0

        if args.cmd == "materialize-rclone":
            import vault_backup

            try:
                result = vault_backup.materialize_rclone(vault.path, args.config, vault=vault)
            except vault_backup.BackupError as exc:
                print(f"错误：{exc}", file=sys.stderr)
                return 3
            print(
                f"已生成 {result['config']}（{result['bytes']} 字节，"
                f"sections: {', '.join(result['sections']) or '空'}）"
            )
            return 0

        if args.cmd == "import-db":
            try:
                report = cred_db.import_vault(
                    vault,
                    db_path=args.db,
                    key_path=args.cred_key_file,
                    overwrite=args.overwrite,
                    dry_run=args.dry_run,
                )
            except cred_db.CredDBError as exc:
                print(f"错误：{exc}", file=sys.stderr)
                return 3
            if args.json:
                print(json.dumps(report, ensure_ascii=False, sort_keys=True))
            else:
                print(
                    f"vault_total={report['vault_total']} imported={report['imported']} "
                    f"updated={report['updated']} skipped_existing={report['skipped_existing']} "
                    f"db_total={report['db_total']} "
                    f"fingerprint_matched={report['fingerprint_matched']} "
                    f"fingerprint_mismatched={report['fingerprint_mismatched']} "
                    f"reconciled={'yes' if report['reconciled'] else 'no'}"
                )
            return 0 if report["reconciled"] and not report["failed"] else 1

        if args.cmd == "doctor":
            rows = vault.doctor()
            width = max(len(r["item"]) for r in rows) if rows else 10
            for r in rows:
                print(f"[{r['level']:<5}] {r['item']:<{width}}  {r['note']}")
            if args.strict and any(r["level"] in ("warn", "BLOCK", "FAIL") for r in rows):
                return 1
            return 0
    except VaultError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
