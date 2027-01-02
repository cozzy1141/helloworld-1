"""Minimal db-hub-bridge implementation for frozen S1-S8 tests."""
import json
import os
import re
import secrets
import shutil
import sqlite3
import time

MAX_BATCH = 100
MAX_BATCH_BYTES = 512000
DATA_TABLES = ("keeper_tasks", "envelopes", "handles", "blobs")


class Denied(Exception):
    pass


class AuditFailed(Exception):
    pass


class DialectRejected(Exception):
    pass


class SqliteFull(Exception):
    pass


class Backpressure(Exception):
    def __init__(self, status=429, retry_after=1, message=None):
        self.status = status
        self.retry_after = retry_after
        super().__init__(message or f"backpressure status={status} retry_after={retry_after}")


_GRANTS = {}


def issue_grant(op):
    token = "cbd_" + secrets.token_urlsafe(24)
    _GRANTS[token] = {"op": op}
    return token


def open_dialect(name):
    if name == "sqlite":
        return "sqlite"
    raise DialectRejected(f"dialect not supported: {name}")


def redact(text):
    text = str(text)
    text = re.sub(r"cbd_[A-Za-z0-9_\-]+", "cbd_***", text)
    text = re.sub(r"(body=)\S+", r"\1***", text)
    return text


def renew_grant_file(path, op):
    old = None
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                raw = fh.read().strip()
            old = raw
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    old = parsed.get("grant") or parsed.get("token") or raw
            except Exception:
                pass
        except OSError:
            old = None
    if old:
        _GRANTS.pop(old, None)
    token = issue_grant(op)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (token + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.chmod(path, 0o600)
    return token


class Hub:
    def __init__(self, db_path):
        self.db_path = db_path
        parent = os.path.dirname(os.path.abspath(db_path))
        if parent and not os.path.isdir(parent):
            os.makedirs(parent, exist_ok=True)
        self._conn = sqlite3.connect(db_path)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self.fail_audit = False
        self._writers = set()
        self._blobcas_enabled = False
        self._metrics = {
            "append_total": 0,
            "append_latency": 0.0,
            "backpressure_429_total": 0,
            "queue_depth": 0,
            "sqlite_full_total": 0,
            "restore_total": 0,
        }

    def _require(self, grant, op):
        rec = _GRANTS.get(grant) if isinstance(grant, str) else None
        if rec is None:
            raise Denied("invalid grant")
        if rec["op"] != op and rec["op"] != "admin":
            raise Denied(f"grant op {rec['op']} cannot {op}")

    def _record_event(self, kind, detail=""):
        with self._conn:
            self._conn.execute(
                "INSERT INTO evidence_events(kind, detail, created_at) VALUES (?,?,?)",
                (kind, detail, time.time()),
            )

    def migrate(self):
        with self._conn:
            for table in DATA_TABLES:
                self._conn.execute(
                    f"CREATE TABLE IF NOT EXISTS {table} ("
                    "key TEXT PRIMARY KEY, body TEXT, updated_at REAL)"
                )
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS evidence_events ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, "
                "detail TEXT, created_at REAL)"
            )
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS _db_hub_cursors ("
                "cursor TEXT PRIMARY KEY, applied INTEGER, created_at REAL)"
            )
            exists = self._conn.execute(
                "SELECT 1 FROM evidence_events WHERE kind='db_hub_migrated' LIMIT 1"
            ).fetchone()
            if not exists:
                self._conn.execute(
                    "INSERT INTO evidence_events(kind, detail, created_at) VALUES (?,?,?)",
                    ("db_hub_migrated", "five tables migrated", time.time()),
                )

    def append_batch(self, grant, items, cursor=None):
        self._require(grant, "append")
        items = list(items or [])
        if len(items) > MAX_BATCH:
            self._record_event("data_backpressure_429", f"items={len(items)}")
            self._metrics["backpressure_429_total"] += 1
            raise Backpressure(status=429, retry_after=1)

        total_bytes = 0
        for item in items:
            body = item.get("body", "") if isinstance(item, dict) else ""
            if isinstance(body, str):
                total_bytes += len(body.encode("utf-8"))
            else:
                total_bytes += len(body or b"")
        if total_bytes > MAX_BATCH_BYTES:
            self._metrics["sqlite_full_total"] += 1
            raise SqliteFull("SQLITE_FULL: batch body quota exceeded")

        t0 = time.time()
        try:
            with self._conn:
                if cursor is not None:
                    seen = self._conn.execute(
                        "SELECT 1 FROM _db_hub_cursors WHERE cursor=?", (cursor,)
                    ).fetchone()
                    if seen:
                        return {"applied": 0, "cursor": cursor}
                applied = 0
                for item in items:
                    if not isinstance(item, dict):
                        raise Denied("malformed batch item")
                    table = item.get("table")
                    if table not in DATA_TABLES:
                        raise Denied(f"table denied: {table}")
                    key = item.get("key")
                    body = item.get("body", "")
                    if not isinstance(body, str):
                        body = json.dumps(body, ensure_ascii=False)
                    self._conn.execute(
                        f"INSERT OR REPLACE INTO {table}(key, body, updated_at) VALUES (?,?,?)",
                        (key, body, time.time()),
                    )
                    applied += 1
                self._conn.execute(
                    "INSERT INTO evidence_events(kind, detail, created_at) VALUES (?,?,?)",
                    ("data_append_ok", f"cursor={cursor} applied={applied}", time.time()),
                )
                if cursor is not None:
                    self._conn.execute(
                        "INSERT OR REPLACE INTO _db_hub_cursors(cursor, applied, created_at) VALUES (?,?,?)",
                        (cursor, applied, time.time()),
                    )
                if self.fail_audit:
                    raise AuditFailed("audit write failed")
        except AuditFailed:
            raise
        except sqlite3.OperationalError as exc:
            if "full" in str(exc).lower():
                self._metrics["sqlite_full_total"] += 1
                raise SqliteFull("SQLITE_FULL") from exc
            raise

        self._metrics["append_total"] += 1
        self._metrics["append_latency"] = max(0.0, (time.time() - t0) * 1000.0)
        return {"applied": applied, "cursor": cursor}

    def read(self, grant, table):
        self._require(grant, "read")
        if table not in DATA_TABLES:
            raise Denied(f"table denied: {table}")
        rows = self._conn.execute(f"SELECT key, body FROM {table}").fetchall()
        return [{"key": row[0], "body": row[1]} for row in rows]

    def metrics(self):
        return dict(self._metrics)

    def backup(self, path):
        try:
            self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error:
            pass
        dst = sqlite3.connect(path)
        try:
            self._conn.backup(dst)
        finally:
            dst.close()

    def card(self):
        counts = {}
        for table in DATA_TABLES:
            counts[table] = self._conn.execute(
                f"SELECT count(*) FROM {table}"
            ).fetchone()[0]
        row = self._conn.execute(
            "SELECT created_at FROM evidence_events WHERE kind='data_append_ok' "
            "ORDER BY id DESC LIMIT 1"
        ).fetchone()
        last = str(row[0]) if row else "暂无"
        return (
            f"DB中枢 已迁移 keeper_tasks={counts['keeper_tasks']} "
            f"envelopes={counts['envelopes']} handles={counts['handles']} "
            f"blobs={counts['blobs']} 最近data_append_ok={last}"
        )

    def presentation(self, fault=None):
        if fault:
            return f"DB中枢故障 {fault}，请处理"
        row = self._conn.execute(
            "SELECT count(*) FROM evidence_events WHERE kind LIKE 'data_%' "
            "OR kind='litestream_restore_ok'"
        ).fetchone()
        if not row or row[0] == 0:
            return "DB中枢：暂无证据行"
        return f"DB中枢：证据行 {row[0]} 条"

    def register_writer(self, name):
        self._writers.add(name)
        return name

    def remove_writer(self, name):
        self._writers.discard(name)
        return name

    def writers(self):
        return sorted(self._writers)

    def enable_blobcas(self, retention_verified=False):
        if not retention_verified:
            raise Denied("blobcas requires retention sweep and ref_count verification")
        self._blobcas_enabled = True
        return True


def restore(bak, db):
    for suffix in ("", "-wal", "-shm"):
        try:
            os.remove(db + suffix)
        except FileNotFoundError:
            pass
    shutil.copyfile(bak, db)
    hub = Hub(db)
    with hub._conn:
        hub._conn.execute(
            "INSERT INTO evidence_events(kind, detail, created_at) VALUES (?,?,?)",
            ("litestream_restore_ok", f"backup={bak}", time.time()),
        )
    hub._metrics["restore_total"] += 1
    return hub
