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

    def __init__(self, path: Path | None = None, key_path: Path | None = None) -> None:
        self.path = Path(path or VAULT_PATH)
        self.key_path = Path(key_path or KEY_PATH)
        self._lock = _lock_for(self.path)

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

    # —— 条目操作 ——

    def put(self, name: str, payload: Any, meta: dict[str, str] | None = None) -> None:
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

    def get(self, name: str) -> Any:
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

    def meta(self, name: str) -> dict[str, Any]:
        """条目元数据（不含秘密）。不存在时返回空字典。"""
        entry = self._load()["entries"].get(name)
        return dict(entry.get("meta") or {}) if entry else {}

    def names(self) -> list[str]:
        return sorted(self._load()["entries"])

    def delete(self, name: str) -> bool:
        with self._lock, self._file_lock():
            doc = self._load()
            existed = doc["entries"].pop(name, None) is not None
            if existed:
                self._save(doc)
            return existed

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
                self.get(name)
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
            doc = vault._load()
            for name in sorted(doc["entries"]):
                entry = doc["entries"][name]
                meta_json = json.dumps(entry.get("meta") or {}, ensure_ascii=False)
                print(f"{name:<24} {entry.get('created', '?')}  {meta_json}")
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
