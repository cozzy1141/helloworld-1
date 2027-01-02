"""Minimal db-hub-bridge implementation for frozen S1-S8 tests."""
import json, os, re, secrets, shutil, sqlite3, time
from contextlib import closing
MAX_BATCH = 100
MAX_BATCH_BYTES = 512000
DATA_TABLES = ("keeper_tasks", "envelopes", "handles", "blobs")
METRIC_KEYS = ("append_total", "append_latency", "backpressure_429_total", "queue_depth", "sqlite_full_total", "restore_total")
_SCHEMA = tuple(f"CREATE TABLE IF NOT EXISTS {t} (key TEXT PRIMARY KEY, body TEXT, updated_at REAL)" for t in DATA_TABLES) + (
    "CREATE TABLE IF NOT EXISTS evidence_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, detail TEXT, created_at REAL)",
    "CREATE TABLE IF NOT EXISTS _db_hub_cursors (cursor TEXT PRIMARY KEY, applied INTEGER, created_at REAL)")
_EVENT_SQL = "INSERT INTO evidence_events(kind, detail, created_at) VALUES (?,?,?)"
_GRANT_RE, _BODY_RE, _GRANTS = re.compile(r"cbd_[\w\-]+"), re.compile(r"(body=)\S+"), {}
class Denied(Exception): pass
class AuditFailed(Exception): pass
class DialectRejected(Exception): pass
class SqliteFull(Exception): pass
class Backpressure(Exception):
    def __init__(self, status=429, retry_after=1, message=None):
        self.status, self.retry_after = status, retry_after
        super().__init__(message or f"backpressure status={status} retry_after={retry_after}")
def issue_grant(op):
    token = "cbd_" + secrets.token_urlsafe(24); _GRANTS[token] = {"op": op}; return token
def open_dialect(name):
    if name == "sqlite": return name
    raise DialectRejected(f"dialect not supported: {name}")
def redact(text):
    return _BODY_RE.sub(r"\1***", _GRANT_RE.sub("cbd_***", str(text)))
def renew_grant_file(path, op):
    try:
        with open(path, encoding="utf-8") as fh: old = fh.read().strip()
    except OSError: old = ""
    if old: _GRANTS.pop(old, None)
    token = issue_grant(op); fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh: fh.write(token + "\n")
    os.chmod(path, 0o600); return token
def _insert_event(conn, kind, detail=""):
    conn.execute(_EVENT_SQL, (kind, detail, time.time()))
def _batch_bytes(items):
    total = 0
    for item in items:
        body = item.get("body", "") if isinstance(item, dict) else ""
        total += len(body.encode("utf-8")) if isinstance(body, str) else len(body or b"")
    return total
class Hub:
    def __init__(self, db_path):
        self.db_path = db_path; os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self._conn = sqlite3.connect(db_path); self._conn.execute("PRAGMA journal_mode=WAL")
        self.fail_audit, self._writers, self._blobcas_enabled = False, set(), False
        self._metrics = {k: (0.0 if k == "append_latency" else 0) for k in METRIC_KEYS}
    def _require(self, grant, op):
        rec = _GRANTS.get(grant) if isinstance(grant, str) else None
        if not rec or rec["op"] not in (op, "admin"): raise Denied("grant denied")
    def _event(self, kind, detail=""):
        with self._conn: _insert_event(self._conn, kind, detail)
    def migrate(self):
        with self._conn:
            for ddl in _SCHEMA: self._conn.execute(ddl)
            if not self._conn.execute("SELECT 1 FROM evidence_events WHERE kind='db_hub_migrated' LIMIT 1").fetchone():
                _insert_event(self._conn, "db_hub_migrated", "five tables migrated")
    @staticmethod
    def _norm(item):
        if not isinstance(item, dict) or item.get("table") not in DATA_TABLES: raise Denied("denied batch item")
        body = item.get("body", "")
        if not isinstance(body, str): body = json.dumps(body, ensure_ascii=False)
        return item["table"], item.get("key"), body
    def append_batch(self, grant, items, cursor=None):
        self._require(grant, "append"); items = list(items or [])
        if len(items) > MAX_BATCH:
            self._event("data_backpressure_429", f"items={len(items)}"); self._metrics["backpressure_429_total"] += 1
            raise Backpressure(429, 1)
        if _batch_bytes(items) > MAX_BATCH_BYTES:
            self._metrics["sqlite_full_total"] += 1; raise SqliteFull("SQLITE_FULL: batch body quota exceeded")
        started = time.time()
        try:
            with self._conn as conn:
                if cursor and conn.execute("SELECT 1 FROM _db_hub_cursors WHERE cursor=?", (cursor,)).fetchone():
                    return {"applied": 0, "cursor": cursor}
                rows = [self._norm(item) for item in items]; now = time.time()
                for table, key, body in rows:
                    conn.execute(f"INSERT OR REPLACE INTO {table}(key, body, updated_at) VALUES (?,?,?)", (key, body, now))
                _insert_event(conn, "data_append_ok", f"cursor={cursor} applied={len(rows)}")
                if cursor is not None:
                    conn.execute("INSERT OR REPLACE INTO _db_hub_cursors(cursor, applied, created_at) VALUES (?,?,?)", (cursor, len(rows), now))
                if self.fail_audit: raise AuditFailed("audit write failed")
        except sqlite3.OperationalError as exc:
            if "full" in str(exc).lower():
                self._metrics["sqlite_full_total"] += 1; raise SqliteFull("SQLITE_FULL") from exc
            raise
        self._metrics["append_total"] += 1; self._metrics["append_latency"] = max(0.0, (time.time() - started) * 1000.0)
        return {"applied": len(rows), "cursor": cursor}
    def read(self, grant, table):
        self._require(grant, "read")
        if table not in DATA_TABLES: raise Denied(f"table denied: {table}")
        rows = self._conn.execute(f"SELECT key, body FROM {table}").fetchall()
        return [{"key": key, "body": body} for key, body in rows]
    def metrics(self):
        return dict(self._metrics)
    def backup(self, path):
        with closing(sqlite3.connect(path)) as dst: self._conn.backup(dst)
    def card(self):
        counts = " ".join(f"{t}={self._conn.execute(f'SELECT count(*) FROM {t}').fetchone()[0]}" for t in DATA_TABLES)
        row = self._conn.execute("SELECT created_at FROM evidence_events WHERE kind='data_append_ok' ORDER BY id DESC LIMIT 1").fetchone()
        return f"DB中枢 已迁移 {counts} 最近data_append_ok={row[0] if row else '暂无'}"
    def presentation(self, fault=None):
        if fault: return f"DB中枢故障 {fault}，请处理"
        count = self._conn.execute("SELECT count(*) FROM evidence_events WHERE kind LIKE 'data_%' OR kind='litestream_restore_ok'").fetchone()[0]
        return f"DB中枢：证据行 {count} 条" if count else "DB中枢：暂无证据行"
    def register_writer(self, name):
        self._writers.add(name); return name
    def remove_writer(self, name):
        self._writers.discard(name); return name
    def writers(self):
        return sorted(self._writers)
    def enable_blobcas(self, retention_verified=False):
        if not retention_verified: raise Denied("blobcas requires retention sweep and ref_count verification")
        self._blobcas_enabled = True; return True
def restore(bak, db):
    for suffix in ("", "-wal", "-shm"):
        if os.path.exists(db + suffix): os.remove(db + suffix)
    shutil.copyfile(bak, db); hub = Hub(db)
    hub._event("litestream_restore_ok", f"backup={bak}"); hub._metrics["restore_total"] += 1
    return hub
