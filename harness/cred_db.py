#!/usr/bin/env python3
"""colab-lab 统一凭证库（bridge.db cred_secrets）双读 / 导入 / 事件日志。

设计约束：
- 密文格式与 bridge `internal/credbroker` 完全一致：
  AES-256-GCM，随机 96-bit nonce，AAD = `credbridge-key-v1|name|kind|version`；
  DB 中 nonce/ciphertext 为 RawStd base64（无 `=` padding）；
  fingerprint = HMAC-SHA256(HMAC-SHA256(master, "credbridge-fingerprint-v1"), secret) 前 16 hex。
- 只读取/写入 `cred_secrets`、`cred_events`；schema 版本与 bridge `credevents`
  migration 1..4 对齐，绝不修改 bridge 的其它表。
- 主密钥文件必须 0600、常规文件、非符号链接；明文和主密钥绝不进 DB、日志、报告。
- vault.json 中的 payload/meta 以 JSON envelope 存入 cred_secrets 的 secret 字段，
  bridge 侧将其视为不透明字符串，colab-lab 读出后还原 payload 与 meta。
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import json
import os
import re
import sqlite3
import stat
import time
import urllib.parse
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import config

KEY_KIND_SITE = "site"
CIPHER = "aes-256-gcm"
ENC_VERSION = 1
MASTER_KEY_BYTES = 32
NONCE_BYTES = 12
CRED_SCHEMA_VERSION = 4
DEFAULT_KIND = KEY_KIND_SITE
ENVELOPE_MARKER = "colab_lab_vault"
ENVELOPE_VERSION = 1
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$")

MAX_DETAIL_BYTES = 2048
MAX_REASON_BYTES = 1024
MAX_METADATA_BYTES = 4096
MAX_NAME_CHARS = 512
MAX_ACTOR_CHARS = 128
MAX_KIND_CHARS = 32
MAX_USERNAME_CHARS = 512
MAX_UPSTREAM_CHARS = 2048
MAX_POLICY_CHARS = 8192

_TOKEN_RE = re.compile(r"\b(?:cbt|cbk|cba|cnb)_[A-Za-z0-9_-]{8,}\b")
_SECRETISH_RE = re.compile(r"(?i)(authorization|bearer|token|secret|password)\s*[:=]\s*\S+")


class CredDBError(RuntimeError):
    """统一凭证库错误；消息中不包含明文或主密钥。"""

    def __init__(self, message: str, code: str = "cred_db_error") -> None:
        super().__init__(message)
        self.code = code


# 与 bridge internal/credevents/schema.go migration 1..4 逐字一致（含尾部换行）。
# 顺序、名称、SQL 内容决定 cred_schema_migrations.checksum；不要格式化/重排。
MIGRATIONS: list[tuple[int, str, str]] = [
    (
        1,
        "cred_events_and_capabilities",
        """
CREATE TABLE IF NOT EXISTS cred_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id TEXT NOT NULL UNIQUE,
	ts INTEGER NOT NULL,
	actor TEXT NOT NULL DEFAULT '',
	event TEXT NOT NULL,
	entry TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT '',
	capability_id TEXT NOT NULL DEFAULT '',
	trace TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	lane_id TEXT NOT NULL DEFAULT '',
	lease_id TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL DEFAULT '',
	repo TEXT NOT NULL DEFAULT '',
	ref TEXT NOT NULL DEFAULT '',
	op TEXT NOT NULL DEFAULT '',
	scope TEXT NOT NULL DEFAULT '',
	grant_type TEXT NOT NULL DEFAULT '',
	target_ref TEXT NOT NULL DEFAULT '',
	decision TEXT NOT NULL DEFAULT '',
	code TEXT NOT NULL DEFAULT '',
	result TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT '',
	detail TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	CHECK (length(entry) <= 512),
	CHECK (length(trace) <= 512),
	CHECK (length(lane_id) <= 512),
	CHECK (length(lease_id) <= 512),
	CHECK (length(repo) <= 512),
	CHECK (length(ref) <= 512),
	CHECK (length(reason) <= 1024),
	CHECK (length(detail) <= 2048),
	CHECK (length(metadata_json) <= 4096)
);
CREATE INDEX IF NOT EXISTS idx_cred_events_ts ON cred_events(ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_decision_code ON cred_events(decision, code, ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_trace ON cred_events(trace, ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_lane ON cred_events(lane_id, ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_repo ON cred_events(repo, ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_cap ON cred_events(capability_id, ts);

CREATE TABLE IF NOT EXISTS cred_capabilities (
	capability_id TEXT PRIMARY KEY,
	kind TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'active',
	entries_json TEXT NOT NULL DEFAULT '[]',
	ops_json TEXT NOT NULL DEFAULT '[]',
	ref_allow_json TEXT NOT NULL DEFAULT '[]',
	ref_deny_json TEXT NOT NULL DEFAULT '[]',
	repo TEXT NOT NULL DEFAULT '',
	trace TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	lane_id TEXT NOT NULL DEFAULT '',
	lease_id TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL DEFAULT '',
	derived_from TEXT NOT NULL DEFAULT '',
	issued_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	max_expires_at INTEGER NOT NULL DEFAULT 0,
	revoked_at INTEGER NOT NULL DEFAULT 0,
	revoke_reason TEXT NOT NULL DEFAULT '',
	renew_count INTEGER NOT NULL DEFAULT 0,
	last_renew_at INTEGER NOT NULL DEFAULT 0,
	renew_interval_s INTEGER NOT NULL DEFAULT 0,
	max_renews INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	CHECK (length(repo) <= 512),
	CHECK (length(trace) <= 512),
	CHECK (length(lane_id) <= 512),
	CHECK (length(lease_id) <= 512),
	CHECK (length(revoke_reason) <= 1024)
);
CREATE INDEX IF NOT EXISTS idx_cred_cap_status_expires ON cred_capabilities(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_cred_cap_lease ON cred_capabilities(lease_id, status);
CREATE INDEX IF NOT EXISTS idx_cred_cap_lane ON cred_capabilities(lane_id, status);
""",
    ),
    (
        2,
        "cred_events_ref_indexes",
        """
CREATE INDEX IF NOT EXISTS idx_cred_events_ref ON cred_events(ref, ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_repo_ref ON cred_events(repo, ref, ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_lane_decision ON cred_events(lane_id, decision, ts);
""",
    ),
    (
        3,
        "cred_secrets_table",
        """
CREATE TABLE IF NOT EXISTS cred_secrets (
	name TEXT PRIMARY KEY,
	kind TEXT NOT NULL DEFAULT '',
	cipher TEXT NOT NULL DEFAULT 'aes-256-gcm',
	enc_version INTEGER NOT NULL DEFAULT 1,
	nonce TEXT NOT NULL DEFAULT '',
	ciphertext TEXT NOT NULL DEFAULT '',
	version INTEGER NOT NULL DEFAULT 1,
	fingerprint TEXT NOT NULL DEFAULT '',
	username TEXT NOT NULL DEFAULT '',
	upstream TEXT NOT NULL DEFAULT '',
	policy_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL DEFAULT 0,
	expires_at INTEGER NOT NULL DEFAULT 0,
	rotate_after_days INTEGER NOT NULL DEFAULT 0,
	last_used_at INTEGER NOT NULL DEFAULT 0,
	use_count INTEGER NOT NULL DEFAULT 0,
	CHECK (length(name) BETWEEN 1 AND 128),
	CHECK (length(kind) <= 32),
	CHECK (length(cipher) <= 64),
	CHECK (length(enc_version) >= 1),
	CHECK (length(nonce) <= 128),
	CHECK (length(ciphertext) <= 65536),
	CHECK (length(fingerprint) <= 128),
	CHECK (length(username) <= 512),
	CHECK (length(upstream) <= 2048),
	CHECK (length(policy_json) <= 8192)
);
CREATE INDEX IF NOT EXISTS idx_cred_secrets_kind ON cred_secrets(kind);
CREATE INDEX IF NOT EXISTS idx_cred_secrets_updated ON cred_secrets(updated_at);
""",
    ),
    (
        4,
        "cred_events_traffic_bytes",
        """
ALTER TABLE cred_events ADD COLUMN bytes_in INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cred_events ADD COLUMN bytes_out INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_cred_events_event_repo ON cred_events(event, repo, ts);
CREATE INDEX IF NOT EXISTS idx_cred_events_event_lane ON cred_events(event, lane_id, ts);
""",
    ),
]


# ---------------------------------------------------------------------------
# paths / key / crypto
# ---------------------------------------------------------------------------


def default_db_path() -> Path:
    return config.cred_db_path()


def default_key_path() -> Path:
    return config.cred_key_file()


def audit_log_path() -> Path:
    return config.config_dir() / "audit.jsonl"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def load_master_key(path: str | os.PathLike[str]) -> bytes:
    """读取 bridge cred-broker master.key；仅接受 32 字节（raw/base64/hex）。"""
    p = Path(path)
    try:
        st = os.lstat(p)
    except FileNotFoundError as exc:
        raise CredDBError(f"master key file {p} does not exist", "key_missing") from exc
    except OSError as exc:
        raise CredDBError(f"master key file {p} is not readable", "key_unreadable") from exc
    if stat.S_ISLNK(st.st_mode):
        raise CredDBError(f"master key file {p} must not be a symlink", "key_symlink")
    if not stat.S_ISREG(st.st_mode):
        raise CredDBError(f"master key file {p} is not a regular file", "key_not_regular")
    mode = stat.S_IMODE(st.st_mode)
    if mode & 0o077:
        raise CredDBError(
            f"master key mode {mode:04o} must be 0600", "key_permissions"
        )
    try:
        raw = p.read_bytes()
    except OSError as exc:
        raise CredDBError(f"master key file {p} is not readable", "key_unreadable") from exc

    trimmed = raw.strip()
    if len(trimmed) == MASTER_KEY_BYTES:
        return trimmed

    text = trimmed.decode("ascii", errors="ignore")
    if len(text) == 64:
        try:
            decoded = bytes.fromhex(text)
            if len(decoded) == MASTER_KEY_BYTES:
                return decoded
        except ValueError:
            pass

    candidates: list[bytes] = []
    padded = text + "=" * (-len(text) % 4)
    for decoder in (
        lambda s: base64.b64decode(s, validate=True),
        lambda s: base64.urlsafe_b64decode(s),
    ):
        for value in (text, padded):
            if not value:
                continue
            try:
                decoded = decoder(value)
            except Exception:
                continue
            if len(decoded) == MASTER_KEY_BYTES and decoded not in candidates:
                candidates.append(decoded)
    if len(candidates) == 1:
        return candidates[0]
    raise CredDBError(
        f"master key must decode to {MASTER_KEY_BYTES} bytes", "key_format"
    )


def _aad(name: str, kind: str, version: int) -> bytes:
    return f"credbridge-key-v1|{name}|{kind}|{version}".encode()


def _b64raw_encode(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii").rstrip("=")


def _b64raw_decode(text: str) -> bytes:
    if not isinstance(text, str) or not text:
        raise CredDBError("cred_secrets ciphertext field is empty", "decrypt_failed")
    try:
        return base64.b64decode(text + "=" * (-len(text) % 4), validate=True)
    except Exception as exc:
        raise CredDBError("cred_secrets ciphertext field is not valid base64", "decrypt_failed") from exc


def fingerprint(master: bytes, secret: str) -> str:
    fp_key = hmac.new(master, b"credbridge-fingerprint-v1", hashlib.sha256).digest()
    return hmac.new(fp_key, secret.encode("utf-8"), hashlib.sha256).hexdigest()[:16]


def _seal_secret(
    master: bytes,
    name: str,
    kind: str,
    version: int,
    secret: str,
    username: str = "",
) -> tuple[str, str, str]:
    body_obj: dict[str, Any] = {"secret": secret}
    if username:
        body_obj["username"] = username
    body = json.dumps(body_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    nonce = os.urandom(NONCE_BYTES)
    ct = AESGCM(master).encrypt(nonce, body, _aad(name, kind, version))
    return _b64raw_encode(nonce), _b64raw_encode(ct), fingerprint(master, secret)


def _open_secret_row(master: bytes, row: dict[str, Any]) -> dict[str, Any]:
    name = str(row.get("name", ""))
    kind = str(row.get("kind") or "")
    cipher = str(row.get("cipher") or CIPHER)
    enc_version = int(row.get("enc_version") or ENC_VERSION)
    version = int(row.get("version") or 1)
    if cipher != CIPHER:
        raise CredDBError(f"unsupported cred_secrets cipher {cipher!r}", "decrypt_failed")
    if enc_version != ENC_VERSION:
        raise CredDBError(
            f"unsupported cred_secrets enc_version {enc_version}", "decrypt_failed"
        )
    nonce = _b64raw_decode(str(row.get("nonce", "")))
    if len(nonce) != NONCE_BYTES:
        raise CredDBError("cred_secrets nonce has invalid length", "decrypt_failed")
    ct = _b64raw_decode(str(row.get("ciphertext", "")))
    try:
        body = AESGCM(master).decrypt(nonce, ct, _aad(name, kind, version))
    except Exception as exc:
        raise CredDBError("cred_secrets decryption failed", "decrypt_failed") from exc
    try:
        doc = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise CredDBError("cred_secrets secret payload is not JSON", "decrypt_failed") from exc
    if not isinstance(doc, dict) or not isinstance(doc.get("secret"), str):
        raise CredDBError("cred_secrets secret payload is invalid", "decrypt_failed")
    secret = doc["secret"]
    stored_fp = str(row.get("fingerprint") or "")
    if stored_fp and not hmac.compare_digest(stored_fp, fingerprint(master, secret)):
        raise CredDBError("cred_secrets fingerprint mismatch", "fingerprint_mismatch")
    return {"secret": secret, "username": str(doc.get("username") or "")}


# ---------------------------------------------------------------------------
# vault envelope
# ---------------------------------------------------------------------------


def encode_vault_secret(payload: Any, meta: dict[str, Any] | None = None) -> str:
    doc = {
        "colab_lab_vault": ENVELOPE_VERSION,
        "payload": payload,
        "meta": dict(meta or {}),
    }
    return json.dumps(doc, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def decode_vault_secret(secret: str) -> tuple[Any, dict[str, Any]]:
    try:
        parsed = json.loads(secret)
    except Exception:
        return {"value": secret}, {}
    if (
        isinstance(parsed, dict)
        and parsed.get("colab_lab_vault") == ENVELOPE_VERSION
        and "payload" in parsed
    ):
        meta = parsed.get("meta")
        return parsed["payload"], dict(meta) if isinstance(meta, dict) else {}
    return parsed, {}


def _meta_username(meta: dict[str, Any] | None) -> str:
    if not isinstance(meta, dict):
        return ""
    for key in ("username", "account", "email"):
        val = meta.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()[:MAX_USERNAME_CHARS]
    return ""


# ---------------------------------------------------------------------------
# schema / DB helpers
# ---------------------------------------------------------------------------


def _connect_ro(db_path: Path) -> sqlite3.Connection:
    resolved = db_path.resolve()
    uri = f"file:{urllib.parse.quote(str(resolved), safe='/')}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=2.0)
    conn.row_factory = sqlite3.Row
    return conn


def _connect_rw(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=5.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def _table_exists(conn: sqlite3.Connection, table: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone()
    return row is not None


def _split_sql(sql: str) -> list[str]:
    return [stmt.strip() for stmt in sql.split(";") if stmt.strip()]


def ensure_schema(db_path: str | os.PathLike[str]) -> None:
    """确保 DB 具备 bridge cred_events/cred_secrets schema（迁移 1..4 校验和校验）。"""
    p = Path(db_path)
    if p.exists() and p.is_dir():
        raise CredDBError(f"cred DB path {p} is a directory", "db_unavailable")
    p.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    conn = _connect_rw(p)
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute(
            """CREATE TABLE IF NOT EXISTS cred_schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                checksum TEXT NOT NULL,
                applied_at INTEGER NOT NULL,
                applied_by TEXT NOT NULL DEFAULT ''
            )"""
        )
        conn.execute("BEGIN IMMEDIATE")
        try:
            rows = {
                int(r["version"]): str(r["checksum"])
                for r in conn.execute(
                    "SELECT version, checksum FROM cred_schema_migrations"
                ).fetchall()
            }
            if rows and max(rows) > CRED_SCHEMA_VERSION:
                raise CredDBError(
                    "credential schema is newer than this binary", "schema_too_new"
                )
            for version, name, sql in MIGRATIONS:
                checksum = hashlib.sha256(sql.encode("utf-8")).hexdigest()
                if version in rows:
                    if rows[version] != checksum:
                        raise CredDBError(
                            f"cred schema migration {version} checksum mismatch",
                            "schema_checksum",
                        )
                    continue
                for stmt in _split_sql(sql):
                    try:
                        conn.execute(stmt)
                    except sqlite3.OperationalError as exc:
                        if "duplicate column name" in str(exc).lower():
                            continue
                        raise
                conn.execute(
                    """INSERT INTO cred_schema_migrations
                    (version, name, checksum, applied_at, applied_by)
                    VALUES(?,?,?,?,?)""",
                    (version, name, checksum, _now_ms(), "colab-lab"),
                )
            user_version = int(conn.execute("PRAGMA user_version").fetchone()[0])
            if user_version == 0:
                conn.execute(f"PRAGMA user_version = {CRED_SCHEMA_VERSION}")
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    except CredDBError:
        raise
    except sqlite3.Error as exc:
        raise CredDBError("failed to initialize credential DB schema", "schema_error") from exc
    finally:
        conn.close()
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass


def _schema_ready(conn: sqlite3.Connection) -> bool:
    return _table_exists(conn, "cred_secrets") and _table_exists(conn, "cred_events")


def db_available(db_path: str | os.PathLike[str]) -> bool:
    p = Path(db_path)
    if not p.is_file():
        return False
    try:
        with contextlib.closing(_connect_ro(p)) as conn:
            return _table_exists(conn, "cred_secrets")
    except Exception:
        return False


def _row_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {k: row[k] for k in row.keys()}


def _select_secret(conn: sqlite3.Connection, name: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM cred_secrets WHERE name=?", (name,)).fetchone()
    return _row_dict(row) if row is not None else None


def _select_all_secrets(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
    rows = conn.execute("SELECT * FROM cred_secrets").fetchall()
    return {str(r["name"]): _row_dict(r) for r in rows}


def read_entry(
    db_path: str | os.PathLike[str],
    key_path: str | os.PathLike[str],
    name: str,
) -> dict[str, Any] | None:
    """从 cred_secrets 读取并解密一条；不存在返回 None，错误抛 CredDBError。"""
    p = Path(db_path)
    if not p.is_file():
        raise CredDBError("cred DB does not exist", "db_missing")
    try:
        conn = _connect_ro(p)
    except sqlite3.Error as exc:
        raise CredDBError("cred DB is unavailable", "db_unavailable") from exc
    try:
        try:
            row = _select_secret(conn, name)
        except sqlite3.Error as exc:
            raise CredDBError("cred DB is unavailable", "db_unavailable") from exc
    finally:
        conn.close()
    if row is None:
        return None
    master = load_master_key(key_path)
    doc = _open_secret_row(master, row)
    payload, meta = decode_vault_secret(doc["secret"])
    return {
        "name": name,
        "payload": payload,
        "meta": meta,
        "secret": doc["secret"],
        "row": row,
    }


def list_names(db_path: str | os.PathLike[str]) -> list[str]:
    p = Path(db_path)
    if not p.is_file():
        raise CredDBError("cred DB does not exist", "db_missing")
    try:
        with contextlib.closing(_connect_ro(p)) as conn:
            rows = conn.execute("SELECT name FROM cred_secrets ORDER BY name").fetchall()
    except sqlite3.Error as exc:
        raise CredDBError("cred DB is unavailable", "db_unavailable") from exc
    return [str(r["name"]) for r in rows]


# ---------------------------------------------------------------------------
# event / audit logging
# ---------------------------------------------------------------------------


def _clean_text(value: Any, limit: int) -> str:
    text = "" if value is None else str(value)
    text = text.replace("\r", " ").replace("\n", " ").replace("\x00", "")
    text = _TOKEN_RE.sub("[redacted]", text)
    text = _SECRETISH_RE.sub("[redacted]", text)
    raw = text.encode("utf-8")
    if len(raw) > limit:
        text = raw[:limit].decode("utf-8", errors="ignore")
    return text


def _clean_metadata(metadata: dict[str, Any] | None) -> str:
    if not metadata:
        return "{}"
    cleaned: dict[str, Any] = {}
    for key, val in metadata.items():
        if isinstance(val, (bool, int, float)) or val is None:
            cleaned[str(key)] = val
        elif isinstance(val, str):
            cleaned[str(key)] = _clean_text(val, 512)
        elif isinstance(val, (list, tuple)):
            cleaned[str(key)] = [
                _clean_text(x, 128) if isinstance(x, str) else x for x in val[:50]
            ]
        else:
            cleaned[str(key)] = _clean_text(json.dumps(val, ensure_ascii=False), 512)
    text = json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    if len(text.encode("utf-8")) > MAX_METADATA_BYTES:
        text = json.dumps({"truncated": True}, separators=(",", ":"))
    return text


def _event_record(
    *,
    event: str,
    entry: str = "",
    kind: str = "",
    decision: str = "",
    code: str = "",
    result: str = "",
    reason: str = "",
    detail: str = "",
    metadata: dict[str, Any] | None = None,
    actor: str = "colab-lab",
    capability_id: str = "",
    trace: str = "",
    lane_id: str = "",
    backend: str = "colab-lab",
) -> dict[str, Any]:
    return {
        "event_id": uuid.uuid4().hex,
        "ts": _now_ms(),
        "actor": _clean_text(actor, MAX_ACTOR_CHARS) or "colab-lab",
        "event": _clean_text(event, 64),
        "entry": _clean_text(entry, MAX_NAME_CHARS),
        "kind": _clean_text(kind or DEFAULT_KIND, MAX_KIND_CHARS),
        "decision": _clean_text(decision, 32),
        "code": _clean_text(code, 64),
        "result": _clean_text(result, 32),
        "reason": _clean_text(reason, MAX_REASON_BYTES),
        "detail": _clean_text(detail, MAX_DETAIL_BYTES),
        "metadata_json": _clean_metadata(metadata),
        "capability_id": _clean_text(capability_id, 128),
        "trace": _clean_text(trace, 128),
        "lane_id": _clean_text(lane_id, 128),
        "backend": _clean_text(backend, 64),
    }


def _insert_event_tx(conn: sqlite3.Connection, ev: dict[str, Any]) -> None:
    cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(cred_events)").fetchall()}
    base_cols = [
        "event_id",
        "ts",
        "actor",
        "event",
        "entry",
        "kind",
        "capability_id",
        "trace",
        "session_id",
        "lane_id",
        "lease_id",
        "backend",
        "repo",
        "ref",
        "decision",
        "code",
        "result",
        "reason",
        "detail",
        "metadata_json",
    ]
    values = [
        ev["event_id"],
        ev["ts"],
        ev["actor"],
        ev["event"],
        ev["entry"],
        ev["kind"],
        ev["capability_id"],
        ev["trace"],
        "",
        ev["lane_id"],
        "",
        ev["backend"],
        "",
        "",
        ev["decision"],
        ev["code"],
        ev["result"],
        ev["reason"],
        ev["detail"],
        ev["metadata_json"],
    ]
    if "bytes_in" in cols and "bytes_out" in cols:
        base_cols.extend(["bytes_in", "bytes_out"])
        values.extend([0, 0])
    placeholders = ",".join("?" for _ in base_cols)
    conn.execute(
        f"INSERT INTO cred_events ({','.join(base_cols)}) VALUES({placeholders})",
        tuple(values),
    )


def _append_audit(ev: dict[str, Any]) -> None:
    """追加本地 audit.jsonl（0600）；只记录元数据，不记录任何凭证值。"""
    path = audit_log_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        meta = json.loads(ev["metadata_json"])
        record = {
            "ts": _iso_now(),
            "event": ev["event"],
            "entry": ev["entry"],
            "kind": ev["kind"],
            "decision": ev["decision"],
            "code": ev["code"],
            "result": ev["result"],
            "reason": ev["reason"],
            "detail": ev["detail"],
            "metadata": meta,
            "actor": ev["actor"],
            "backend": ev["backend"],
        }
        if isinstance(meta, dict):
            for key, val in meta.items():
                if key not in record and isinstance(val, (str, int, float, bool)):
                    record[key] = val
        line = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode(
            "utf-8"
        )
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, line)
        finally:
            os.close(fd)
    except OSError:
        pass


def _event_db_writable(db_path: Path) -> bool:
    if not db_path.is_file():
        return False
    try:
        with contextlib.closing(_connect_ro(db_path)) as conn:
            return _table_exists(conn, "cred_events")
    except Exception:
        return False


def log_event(
    db_path: str | os.PathLike[str],
    event: str,
    *,
    entry: str = "",
    kind: str = "",
    decision: str = "",
    code: str = "",
    result: str = "",
    reason: str = "",
    detail: str = "",
    metadata: dict[str, Any] | None = None,
    actor: str = "colab-lab",
) -> dict[str, Any]:
    """记录一条凭证事件：写 cred_events（若 DB 存在）+ 本地 audit.jsonl。"""
    ev = _event_record(
        event=event,
        entry=entry,
        kind=kind,
        decision=decision,
        code=code,
        result=result,
        reason=reason,
        detail=detail,
        metadata=metadata,
        actor=actor,
    )
    p = Path(db_path)
    if _event_db_writable(p):
        try:
            conn = _connect_rw(p)
            try:
                conn.execute("BEGIN IMMEDIATE")
                _insert_event_tx(conn, ev)
                conn.execute("COMMIT")
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except Exception:
                    pass
            finally:
                conn.close()
        except Exception:
            pass
    _append_audit(ev)
    return ev


# ---------------------------------------------------------------------------
# import / reconciliation / mirror writes
# ---------------------------------------------------------------------------


def _vault_items(vault: Any) -> list[tuple[str, Any, dict[str, Any]]]:
    if hasattr(vault, "_vault_names") and hasattr(vault, "_vault_get"):
        names = sorted(vault._vault_names())
        items = []
        for name in names:
            payload = vault._vault_get(name)
            try:
                meta = vault._vault_meta(name) if hasattr(vault, "_vault_meta") else {}
            except Exception:
                meta = {}
            items.append((name, payload, meta if isinstance(meta, dict) else {}))
        return items
    names = sorted(vault.names())
    items = []
    for name in names:
        payload = vault.get(name)
        try:
            meta = vault.meta(name)
        except Exception:
            meta = {}
        items.append((name, payload, meta if isinstance(meta, dict) else {}))
    return items


def _candidate_rows(
    items: list[tuple[str, Any, dict[str, Any]]], master: bytes
) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    for name, payload, meta in items:
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise CredDBError(f"invalid credential entry name {name!r}", "invalid_name")
        secret = encode_vault_secret(payload, meta)
        fp = fingerprint(master, secret)
        candidates.append(
            {
                "name": name,
                "secret": secret,
                "fingerprint": fp,
                "username": _meta_username(meta),
                "kind": DEFAULT_KIND,
            }
        )
    return candidates


def _upsert_row(
    conn: sqlite3.Connection,
    *,
    name: str,
    kind: str,
    nonce: str,
    ciphertext: str,
    version: int,
    fingerprint_hex: str,
    username: str,
    created_at: int,
    updated_at: int,
    upstream: str = "",
    policy_json: str = "{}",
    expires_at: int = 0,
    rotate_after_days: int = 0,
    last_used_at: int = 0,
    use_count: int = 0,
) -> None:
    conn.execute(
        """INSERT INTO cred_secrets
        (name,kind,cipher,enc_version,nonce,ciphertext,version,fingerprint,
         username,upstream,policy_json,created_at,updated_at,expires_at,
         rotate_after_days,last_used_at,use_count)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(name) DO UPDATE SET
            kind=excluded.kind,
            cipher=excluded.cipher,
            enc_version=excluded.enc_version,
            nonce=excluded.nonce,
            ciphertext=excluded.ciphertext,
            version=excluded.version,
            fingerprint=excluded.fingerprint,
            username=excluded.username,
            upstream=excluded.upstream,
            policy_json=excluded.policy_json,
            created_at=excluded.created_at,
            updated_at=excluded.updated_at,
            expires_at=excluded.expires_at,
            rotate_after_days=excluded.rotate_after_days,
            last_used_at=excluded.last_used_at,
            use_count=excluded.use_count""",
        (
            name,
            kind,
            CIPHER,
            ENC_VERSION,
            nonce,
            ciphertext,
            version,
            fingerprint_hex,
            username[:MAX_USERNAME_CHARS],
            upstream[:MAX_UPSTREAM_CHARS],
            policy_json[:MAX_POLICY_CHARS],
            created_at,
            updated_at,
            expires_at,
            rotate_after_days,
            last_used_at,
            use_count,
        ),
    )


def _reconcile_rows(
    items: list[tuple[str, Any, dict[str, Any]]],
    master: bytes,
    db_rows: dict[str, dict[str, Any]],
    db_error: str,
) -> dict[str, Any]:
    candidates = _candidate_rows(items, master)
    expected = {c["name"]: c for c in candidates}
    matched = 0
    fp_mismatch = 0
    roundtrip_matched = 0
    roundtrip_mismatch = 0
    missing_names: list[str] = []
    fp_mismatch_names: list[str] = []
    roundtrip_names: list[str] = []
    source_manifest: list[str] = []
    db_manifest: list[str] = []

    for c in candidates:
        name = c["name"]
        source_manifest.append(f"{name}:{c['fingerprint']}")
        row = db_rows.get(name)
        if row is None:
            missing_names.append(name)
            db_manifest.append(f"{name}:")
            continue
        row_fp = str(row.get("fingerprint") or "")
        db_manifest.append(f"{name}:{row_fp}")
        if not hmac.compare_digest(row_fp, c["fingerprint"]):
            fp_mismatch += 1
            fp_mismatch_names.append(name)
            continue
        matched += 1
        _, want_payload, want_meta = _item_lookup(items, name)
        try:
            doc = _open_secret_row(master, row)
            got_payload, got_meta = decode_vault_secret(doc["secret"])
        except Exception:
            roundtrip_mismatch += 1
            roundtrip_names.append(name)
            continue
        if got_payload == want_payload and got_meta == want_meta:
            roundtrip_matched += 1
        else:
            roundtrip_mismatch += 1
            roundtrip_names.append(name)

    db_only = sorted(set(db_rows) - set(expected))
    mismatched_names = sorted(set(missing_names) | set(fp_mismatch_names) | set(roundtrip_names))
    reconciled = (
        not db_error
        and not missing_names
        and fp_mismatch == 0
        and roundtrip_mismatch == 0
    )
    return {
        "vault_total": len(items),
        "db_total": len(db_rows),
        "fingerprint_matched": matched,
        "fingerprint_mismatched": fp_mismatch,
        "fingerprint_mismatched_names": sorted(fp_mismatch_names),
        "roundtrip_matched": roundtrip_matched,
        "roundtrip_mismatched": roundtrip_mismatch,
        "missing_in_db": len(missing_names),
        "missing_names": sorted(missing_names),
        "db_only": db_only,
        "mismatched_names": mismatched_names,
        "manifest_sha256_source": hashlib.sha256(
            "\n".join(sorted(source_manifest)).encode()
        ).hexdigest(),
        "manifest_sha256_db": hashlib.sha256(
            "\n".join(sorted(db_manifest)).encode()
        ).hexdigest(),
        "db_error": db_error,
        "reconciled": reconciled,
    }


def _reconcile_items(
    items: list[tuple[str, Any, dict[str, Any]]],
    master: bytes,
    db_path: Path,
) -> dict[str, Any]:
    db_rows: dict[str, dict[str, Any]] = {}
    db_error = ""
    if db_path.is_file():
        try:
            with contextlib.closing(_connect_ro(db_path)) as conn:
                db_rows = _select_all_secrets(conn)
        except Exception:
            db_error = "db_unavailable"
    else:
        db_error = "db_missing"
    return _reconcile_rows(items, master, db_rows, db_error)

def items_by_name(items: list[tuple[str, Any, dict[str, Any]]]) -> dict[str, Any]:
    return {name: (payload, meta) for name, payload, meta in items}


def _item_lookup(
    items: list[tuple[str, Any, dict[str, Any]]], name: str
) -> tuple[str, Any, dict[str, Any]]:
    for item in items:
        if item[0] == name:
            return item
    raise KeyError(name)


def reconcile_vault(
    vault: Any,
    db_path: str | os.PathLike[str] | None = None,
    key_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """只读对账：vault 与 cred_secrets 的条目数、指纹与回读内容。"""
    dbp = Path(db_path) if db_path is not None else default_db_path()
    kp = Path(key_path) if key_path is not None else default_key_path()
    master = load_master_key(kp)
    items = _vault_items(vault)
    return _reconcile_items(items, master, dbp)


def import_vault(
    vault: Any,
    db_path: str | os.PathLike[str] | None = None,
    key_path: str | os.PathLike[str] | None = None,
    *,
    overwrite: bool = False,
    dry_run: bool = False,
    actor: str = "colab-lab",
) -> dict[str, Any]:
    """把 vault 条目加密导入 cred_secrets；原子写 cred_events 的 cred.import 事件。"""
    dbp = Path(db_path) if db_path is not None else default_db_path()
    kp = Path(key_path) if key_path is not None else default_key_path()
    master = load_master_key(kp)
    items = _vault_items(vault)
    candidates = _candidate_rows(items, master)

    imported = 0
    updated = 0
    skipped = 0
    failed = 0

    if dry_run:
        db_rows: dict[str, dict[str, Any]] = {}
        if dbp.is_file():
            try:
                with contextlib.closing(_connect_ro(dbp)) as conn:
                    db_rows = _select_all_secrets(conn)
            except Exception:
                db_rows = {}
        for c in candidates:
            old = db_rows.get(c["name"])
            if old is None:
                imported += 1
            elif str(old.get("fingerprint") or "") == c["fingerprint"]:
                skipped += 1
            elif overwrite:
                updated += 1
            else:
                skipped += 1
        report: dict[str, Any] = {
            "vault_total": len(items),
            "imported": imported,
            "updated": updated,
            "skipped_existing": skipped,
            "failed": failed,
            "dry_run": True,
        }
        report.update(_reconcile_items(items, master, dbp))
        return report

    if not dbp.is_file():
        ensure_schema(dbp)
    else:
        try:
            with contextlib.closing(_connect_ro(dbp)) as conn:
                ready = _schema_ready(conn)
        except Exception:
            ready = False
        if not ready:
            ensure_schema(dbp)

    now = _now_ms()
    writes: list[dict[str, Any]] = []
    conn = _connect_rw(dbp)
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            existing = _select_all_secrets(conn)
            for c in candidates:
                name = c["name"]
                old = existing.get(name)
                if old is None:
                    version = 1
                    created_at = now
                    nonce, ct, fp = _seal_secret(
                        master, name, c["kind"], version, c["secret"], c["username"]
                    )
                    writes.append(
                        {
                            "name": name,
                            "kind": c["kind"],
                            "nonce": nonce,
                            "ciphertext": ct,
                            "version": version,
                            "fingerprint_hex": fp,
                            "username": c["username"],
                            "created_at": created_at,
                            "updated_at": now,
                        }
                    )
                    imported += 1
                elif hmac.compare_digest(
                    str(old.get("fingerprint") or ""), c["fingerprint"]
                ):
                    skipped += 1
                elif overwrite:
                    version = int(old.get("version") or 1) + 1
                    created_at = int(old.get("created_at") or now)
                    nonce, ct, fp = _seal_secret(
                        master, name, c["kind"], version, c["secret"], c["username"]
                    )
                    writes.append(
                        {
                            "name": name,
                            "kind": c["kind"],
                            "nonce": nonce,
                            "ciphertext": ct,
                            "version": version,
                            "fingerprint_hex": fp,
                            "username": c["username"],
                            "created_at": created_at,
                            "updated_at": now,
                            "upstream": str(old.get("upstream") or ""),
                            "policy_json": str(old.get("policy_json") or "{}"),
                            "expires_at": int(old.get("expires_at") or 0),
                            "rotate_after_days": int(old.get("rotate_after_days") or 0),
                            "last_used_at": int(old.get("last_used_at") or 0),
                            "use_count": int(old.get("use_count") or 0),
                        }
                    )
                    updated += 1
                else:
                    skipped += 1

            for w in writes:
                _upsert_row(conn, **w)

            after_rows = _select_all_secrets(conn)
            recon = _reconcile_rows(items, master, after_rows, "")
            ev = _event_record(
                event="cred.import",
                decision="allow",
                code="import_ok",
                result="ok",
                detail=(
                    f"vault_total={len(items)} imported={imported} updated={updated} "
                    f"skipped_existing={skipped} failed={failed} "
                    f"fingerprint_matched={recon['fingerprint_matched']} "
                    f"fingerprint_mismatched={recon['fingerprint_mismatched']}"
                ),
                metadata={
                    "vault_total": len(items),
                    "imported": imported,
                    "updated": updated,
                    "skipped_existing": skipped,
                    "failed": failed,
                    "overwrite": bool(overwrite),
                    "fingerprint_matched": recon["fingerprint_matched"],
                    "fingerprint_mismatched": recon["fingerprint_mismatched"],
                    "roundtrip_matched": recon["roundtrip_matched"],
                    "roundtrip_mismatched": recon["roundtrip_mismatched"],
                    "reconciled": recon["reconciled"],
                },
                actor=actor,
            )
            _insert_event_tx(conn, ev)
            conn.execute("COMMIT")
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            raise
    except CredDBError:
        raise
    except sqlite3.Error as exc:
        raise CredDBError("failed to import vault entries", "import_error") from exc
    finally:
        conn.close()

    _append_audit(ev)

    report = {
        "vault_total": len(items),
        "imported": imported,
        "updated": updated,
        "skipped_existing": skipped,
        "failed": failed,
        "dry_run": False,
    }
    report.update(recon)
    return report


def upsert_vault_entry(
    db_path: str | os.PathLike[str],
    key_path: str | os.PathLike[str],
    name: str,
    payload: Any,
    meta: dict[str, Any] | None = None,
    *,
    actor: str = "colab-lab",
) -> dict[str, Any]:
    """把单条 vault 写入镜像到 cred_secrets（DB 优先读时的写路径）。"""
    if not isinstance(name, str) or not NAME_RE.match(name):
        raise CredDBError(f"invalid credential entry name {name!r}", "invalid_name")
    master = load_master_key(key_path)
    meta = dict(meta or {})
    secret = encode_vault_secret(payload, meta)
    fp = fingerprint(master, secret)
    username = _meta_username(meta)
    now = _now_ms()
    p = Path(db_path)
    if not p.is_file():
        raise CredDBError("cred DB does not exist", "db_missing")
    conn = _connect_rw(p)
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            old = _select_secret(conn, name)
            version = (int(old.get("version") or 1) + 1) if old else 1
            created_at = int(old.get("created_at") or now) if old else now
            nonce, ct, sealed_fp = _seal_secret(master, name, DEFAULT_KIND, version, secret, username)
            _upsert_row(
                conn,
                name=name,
                kind=DEFAULT_KIND,
                nonce=nonce,
                ciphertext=ct,
                version=version,
                fingerprint_hex=sealed_fp,
                username=username,
                created_at=created_at,
                updated_at=now,
                upstream=str(old.get("upstream") or "") if old else "",
                policy_json=str(old.get("policy_json") or "{}") if old else "{}",
                expires_at=int(old.get("expires_at") or 0) if old else 0,
                rotate_after_days=int(old.get("rotate_after_days") or 0) if old else 0,
                last_used_at=int(old.get("last_used_at") or 0) if old else 0,
                use_count=int(old.get("use_count") or 0) if old else 0,
            )
            ev = _event_record(
                event="cred.write",
                entry=name,
                kind=DEFAULT_KIND,
                decision="allow",
                code="mirror_write",
                result="ok",
                detail=f"version={version}",
                metadata={"version": version, "source": "vault.put"},
                actor=actor,
            )
            _insert_event_tx(conn, ev)
            conn.execute("COMMIT")
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            raise
    except CredDBError:
        raise
    except sqlite3.Error as exc:
        raise CredDBError("failed to mirror credential write", "write_error") from exc
    finally:
        conn.close()
    _append_audit(ev)
    return {"name": name, "version": version, "fingerprint": fp}


def delete_entry(
    db_path: str | os.PathLike[str],
    name: str,
    *,
    actor: str = "colab-lab",
) -> bool:
    """删除 cred_secrets 单条并记录 cred.delete 事件。"""
    p = Path(db_path)
    if not p.is_file():
        return False
    conn = _connect_rw(p)
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            old = _select_secret(conn, name)
            if old is not None:
                conn.execute("DELETE FROM cred_secrets WHERE name=?", (name,))
            ev = _event_record(
                event="cred.delete",
                entry=name,
                kind=str(old.get("kind") or DEFAULT_KIND) if old else DEFAULT_KIND,
                decision="allow",
                code="mirror_delete",
                result="ok" if old is not None else "not_found",
                detail="deleted" if old is not None else "not_found",
                metadata={"existed": old is not None},
                actor=actor,
            )
            _insert_event_tx(conn, ev)
            conn.execute("COMMIT")
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            raise
    except sqlite3.Error as exc:
        raise CredDBError("failed to delete credential row", "delete_error") from exc
    finally:
        conn.close()
    _append_audit(ev)
    return old is not None
