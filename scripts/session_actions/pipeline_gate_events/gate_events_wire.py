"""Pipeline gate_events write-back wiring implementation.

Persistent surface: SQLite tables gate_events / gate_event_failures and
event_sources.  The keeper probe only trusts persistent rows whose event
source is active and whose ancestry says is_ancestor=true.
"""
import datetime
import html
import os
import sqlite3
from contextlib import contextmanager

KEYWORD = "pipeline_gate_event"
SEGMENT_ORDER = (
    "trunk-map",
    "merge-queue",
    "build-digest",
    "deploy",
    "gate-events",
)

_EVENT_KEY_FIELDS = ("row_id", "segment", "head", "digest")
_EVENT_FIELDS = (
    "row_id",
    "keyword",
    "segment",
    "head",
    "digest",
    "ts",
    "source",
    "actor",
)
_EVENT_DEFAULTS = {
    "row_id": "",
    "keyword": KEYWORD,
    "segment": "",
    "head": "",
    "digest": "",
    "ts": "",
    "source": "",
    "actor": "",
}
_GATE_EVENT_COLUMNS = ("event_key",) + _EVENT_FIELDS
_FAILURE_COLUMNS = (
    "row_id",
    "keyword",
    "segment",
    "reason",
    "ts",
    "source",
    "actor",
)


def _now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _connect(db_path, row_factory=False):
    conn = sqlite3.connect(db_path)
    if row_factory:
        conn.row_factory = sqlite3.Row
    return conn


@contextmanager
def _db(db_path):
    """Open an initialized SQLite connection and always close it."""
    init_gate_events_db(db_path)
    conn = _connect(db_path, row_factory=True)
    try:
        yield conn
    finally:
        conn.close()


def _select(db_path, table, clauses, params, order):
    sql = f"SELECT * FROM {table}"
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += f" ORDER BY {order}"
    with _db(db_path) as conn:
        return [
            dict(row)
            for row in conn.execute(sql, tuple(params)).fetchall()
        ]


def _insert(conn, table, columns, values):
    marks = ", ".join("?" for _ in columns)
    conn.execute(
        f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({marks})",
        values,
    )


def init_gate_events_db(db_path):
    """Create the persistent gate event tables if missing."""
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    conn = _connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS gate_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                event_key TEXT NOT NULL UNIQUE,
                row_id TEXT NOT NULL,
                keyword TEXT NOT NULL,
                segment TEXT NOT NULL,
                head TEXT NOT NULL,
                digest TEXT NOT NULL,
                ts TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT '',
                actor TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS gate_event_failures (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                row_id TEXT NOT NULL,
                keyword TEXT NOT NULL,
                segment TEXT NOT NULL,
                reason TEXT NOT NULL,
                ts TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT '',
                actor TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS event_sources (
                source_id TEXT PRIMARY KEY,
                active INTEGER NOT NULL DEFAULT 1,
                registered_by TEXT NOT NULL DEFAULT '',
                registered_at TEXT NOT NULL DEFAULT '',
                removed_by TEXT NOT NULL DEFAULT '',
                removed_at TEXT NOT NULL DEFAULT '',
                restored_by TEXT NOT NULL DEFAULT '',
                restored_at TEXT NOT NULL DEFAULT '',
                resume_path TEXT NOT NULL DEFAULT ''
            );
            """
        )
        conn.commit()
    finally:
        conn.close()


def _source_dict(row):
    if row is None:
        # Missing source ids are a public API case (get/remove/restore).
        return None
    source = dict(row)
    source["active"] = bool(source.get("active"))
    return source


def _fetch_source(conn, source_id):
    row = conn.execute(
        "SELECT * FROM event_sources WHERE source_id = ?", (source_id,)
    ).fetchone()
    return _source_dict(row)


def register_event_source(db_path, source_id, actor):
    now = _now()
    with _db(db_path) as conn:
        conn.execute(
            """
            INSERT INTO event_sources
                (source_id, active, registered_by, registered_at)
            VALUES (?, 1, ?, ?)
            ON CONFLICT(source_id) DO UPDATE SET
                active = 1,
                registered_by = excluded.registered_by,
                registered_at = excluded.registered_at,
                removed_by = '',
                removed_at = ''
            """,
            (source_id, actor or "", now),
        )
        conn.commit()
        return _fetch_source(conn, source_id)


def remove_event_source(db_path, source_id, actor):
    now = _now()
    with _db(db_path) as conn:
        conn.execute(
            """
            UPDATE event_sources
               SET active = 0, removed_by = ?, removed_at = ?
             WHERE source_id = ?
            """,
            (actor or "", now, source_id),
        )
        conn.commit()
        return _fetch_source(conn, source_id)


def restore_event_source(db_path, source_id, actor, resume_path=None):
    now = _now()
    resume_value = None if resume_path is None else str(resume_path)
    with _db(db_path) as conn:
        conn.execute(
            """
            UPDATE event_sources
               SET active = 1,
                   restored_by = ?,
                   restored_at = ?,
                   resume_path = COALESCE(?, resume_path)
             WHERE source_id = ?
            """,
            (actor or "", now, resume_value, source_id),
        )
        conn.commit()
        return _fetch_source(conn, source_id)


def get_event_source(db_path, source_id):
    with _db(db_path) as conn:
        return _fetch_source(conn, source_id)


def list_event_sources(db_path):
    with _db(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM event_sources ORDER BY source_id"
        ).fetchall()
        return [_source_dict(row) for row in rows]


def _normalize_event(event):
    raw = dict(event or {})
    ev = {
        field: str(raw.get(field) or default)
        for field, default in _EVENT_DEFAULTS.items()
    }
    digest = raw.get("digest")
    ev["digest"] = "" if digest is None else str(digest)
    return ev


def _event_key(ev):
    return "|".join(ev[field] for field in _EVENT_KEY_FIELDS)


def _record_failure(db_path, ev, reason):
    record = {**ev, "reason": str(reason), "ts": _now()}
    conn = _connect(db_path)
    try:
        _insert(
            conn,
            "gate_event_failures",
            _FAILURE_COLUMNS,
            tuple(record[column] for column in _FAILURE_COLUMNS),
        )
        conn.commit()
    finally:
        conn.close()


def record_gate_event(db_path, event, writer=None):
    """Write one gate event; idempotent on row_id|segment|head|digest."""
    init_gate_events_db(db_path)
    ev = _normalize_event(event)

    source_id = ev["source"]
    if source_id:
        source = get_event_source(db_path, source_id)
        if not source or not source.get("active"):
            return {
                "ok": False,
                "status": "REJECTED",
                "reason": f"event source not active: {source_id}",
                "row_id": ev["row_id"],
                "segment": ev["segment"],
            }

    key = _event_key(ev)
    try:
        if writer is not None:
            writer(db_path, ev)
        with _db(db_path) as conn:
            try:
                _insert(
                    conn,
                    "gate_events",
                    _GATE_EVENT_COLUMNS,
                    (key,) + tuple(ev[field] for field in _EVENT_FIELDS),
                )
                conn.commit()
            except sqlite3.IntegrityError:
                conn.rollback()
        return {
            "ok": True,
            "status": "recorded",
            "row_id": ev["row_id"],
            "keyword": ev["keyword"],
            "segment": ev["segment"],
            "event_key": key,
        }
    except Exception as exc:  # noqa: BLE001 - surface failure as UNKNOWN
        reason = str(exc)
        try:
            _record_failure(db_path, ev, reason)
        except Exception:  # best effort: still report UNKNOWN to caller
            pass
        return {
            "ok": False,
            "status": "UNKNOWN",
            "reason": reason,
            "row_id": ev["row_id"],
            "keyword": ev["keyword"],
            "segment": ev["segment"],
            "event_key": key,
        }


def read_gate_events(db_path, row_id=None, keyword=None):
    clauses, params = [], []
    for column, value in (("row_id", row_id), ("keyword", keyword)):
        if value is not None:
            clauses.append(f"{column} = ?")
            params.append(value)
    return _select(db_path, "gate_events", clauses, params, "seq ASC")


def read_gate_event_failures(db_path, row_id=None):
    clauses = ["row_id = ?"] if row_id is not None else []
    params = [row_id] if row_id is not None else []
    return _select(db_path, "gate_event_failures", clauses, params, "id ASC")


def _probe_result(verdict, hits, reason):
    return {
        "verdict": verdict,
        "source": "生产持久面",
        "hits": hits,
        "reason": reason,
    }


def keeper_probe(db_path, row_id, keyword, ancestry):
    rows = read_gate_events(db_path, row_id=row_id, keyword=keyword)
    sources = {
        source["source_id"]: source for source in list_event_sources(db_path)
    }
    hits = []
    for row in rows:
        source_id = row.get("source") or ""
        if not source_id:
            # Source-less rows have no registration lifecycle to gate them.
            hits.append(row)
            continue
        source = sources.get(source_id)
        if source is not None and source.get("active"):
            hits.append(row)

    if not hits:
        failures = read_gate_event_failures(db_path, row_id=row_id)
        reason = "no active persistent gate_events row"
        if failures:
            reason = "write failure persisted: " + str(
                failures[0].get("reason") or ""
            )
        return _probe_result("UNKNOWN", [], reason)

    ancestry_ok = (
        isinstance(ancestry, dict) and ancestry.get("is_ancestor") is True
    )
    if not ancestry_ok:
        return _probe_result(
            "UNKNOWN", hits, "ancestry missing or is_ancestor != true"
        )
    return _probe_result(
        "PASS",
        hits,
        "persistent gate_events hit with ancestry is_ancestor=true",
    )


def _make_segment_caller(segment):
    def caller(db_path, event=None, ancestry=None):
        ev = dict(event or {})
        ev.setdefault("segment", segment)
        return record_gate_event(db_path, ev)

    caller.__name__ = "call_segment_" + segment.replace("-", "_")
    return caller


SEGMENT_CALLERS = {
    segment: _make_segment_caller(segment) for segment in SEGMENT_ORDER
}


def harvest_legacy_envelopes(envelopes):
    """Replay legacy envelope harvest counts without mutating input."""
    result = {
        "candidate": 0,
        "applied": 0,
        "unknown": 0,
        "skipped": 0,
        "mismatch": 0,
    }
    for env in envelopes or ():
        if not isinstance(env, dict):
            # Malformed replay item: isolate as skipped instead of crashing.
            result["skipped"] += 1
            continue
        row_id = env.get("row_id")
        task_id = env.get("task_id")
        if not row_id or not task_id:
            result["skipped"] += 1
            continue
        if row_id != task_id:
            result["mismatch"] += 1
            continue
        result["candidate"] += 1
        ci = env.get("ci") if isinstance(env.get("ci"), dict) else {}
        complete = all(
            env.get(key)
            for key in (
                "base_sha",
                "head_sha",
                "then_hash",
                "change_kind",
                "mode",
                "verdict",
            )
        )
        if complete and ci.get("ok") is True:
            result["applied"] += 1
        else:
            result["unknown"] += 1
    return result


def _esc(value):
    return html.escape(str(value or ""))


def _page(title, heading, body):
    return (
        '<!DOCTYPE html><html><head><meta charset="utf-8">'
        f"<title>{title}</title></head><body>"
        f"<h1>{heading}</h1>{body}</body></html>"
    )


def _badge(segment, status):
    seg = _esc(segment)
    st = _esc(status)
    return (
        f'<span class="badge" data-segment="{seg}" data-status="{st}">'
        f"{seg}:{st}</span>"
    )


def render_segment_status_page(rows, failures=None):
    rows = list(rows or [])
    failures = list(failures or [])
    seen = {row.get("segment") for row in rows}
    badges = "".join(
        _badge(segment, "ok" if segment in seen else "pending")
        for segment in SEGMENT_ORDER
    )
    body = [f'<div class="badges">{badges}</div>']
    if failures:
        lines = "".join(
            "<p>UNKNOWN 失败 segment={seg} reason={reason}</p>".format(
                seg=_esc(failure.get("segment")),
                reason=_esc(failure.get("reason")),
            )
            for failure in failures
        )
        body.append(
            f'<section class="failure" data-state="error">{lines}</section>'
        )
    elif not rows:
        body.append('<p class="empty">暂无 gate 事件</p>')
    return _page("gate events", "pipeline segment status", "".join(body))


def render_event_sources_page(sources):
    body = []
    for source in sources or ():
        source_id = _esc(source.get("source_id"))
        active = bool(source.get("active"))
        body.append(
            f'<div class="source" data-source="{source_id}" '
            f'data-active="{str(active).lower()}">'
            f"<span>{source_id}</span>"
            f"<span>注册: {_esc(source.get('registered_by'))}</span>"
        )
        if active:
            body.append('<button data-action="remove">移除</button>')
        else:
            body.append(f"<span>移除: {_esc(source.get('removed_by'))}</span>")
            body.append('<button data-action="restore">恢复</button>')
        body.append("</div>")
    return _page("event sources", "事件来源", "".join(body))
