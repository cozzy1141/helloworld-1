"""Gate events bridge: append-only event identity, judge-once cache, SQLite store, reconciliation."""
import hashlib
import json
import os
import sqlite3

KEYWORD = "keeper_gate_events_bridge"

_CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS keeper_gate_events (
    event_id TEXT PRIMARY KEY,
    row_id TEXT,
    gate TEXT,
    transition TEXT,
    input_hash TEXT,
    verdict TEXT,
    codes TEXT,
    input_refs TEXT,
    judge TEXT,
    revision INTEGER,
    keyword TEXT
)
"""

_INSERT_SQL = """
INSERT OR IGNORE INTO keeper_gate_events (
    event_id, row_id, gate, transition, input_hash, verdict,
    codes, input_refs, judge, revision, keyword
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
"""


def _append_only_trigger(name, operation):
    return """
CREATE TRIGGER IF NOT EXISTS %s
BEFORE %s ON keeper_gate_events
BEGIN
    SELECT RAISE(ABORT, 'keeper_gate_events is append-only');
END
""" % (name, operation)


_SCHEMA_STATEMENTS = (
    _CREATE_TABLE_SQL,
    _append_only_trigger("keeper_gate_events_no_update", "UPDATE"),
    _append_only_trigger("keeper_gate_events_no_delete", "DELETE"),
)


def _canonical_json(value):
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )


def _digest(payload):
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def event_id(row_id, gate, transition, value_hash):
    return _digest(f"{row_id}|{gate}|{transition}|{value_hash}")


def input_hash(row, transition):
    return _digest(_canonical_json({"row": row, "transition": transition}))


def _summary(store):
    events = store.get("events", [])
    stats = store.get("_stats", {})
    verdicts = [event.get("verdict") for event in events]
    return "gate_events 判=%d 复用=%d 过=%d 拦=%d 豁免=%d 总=%d" % (
        stats.get("fresh", 0),
        stats.get("hits", 0),
        verdicts.count("pass"),
        verdicts.count("block"),
        verdicts.count("exempt"),
        len(events),
    )


def _refresh_summary(store):
    store["summary"] = _summary(store)


def _increment(counter, key):
    counter[key] = counter.get(key, 0) + 1


def _build_event(row, transition, value_hash, decision):
    gate = row.get("gate") or "green"
    row_id = row.get("id")
    return {
        "event_id": event_id(row_id, gate, transition, value_hash),
        "row_id": row_id,
        "gate": gate,
        "transition": transition,
        "input_hash": value_hash,
        "verdict": decision.get("verdict"),
        "codes": list(decision.get("codes") or []),
        "input_refs": list(decision.get("input_refs") or []),
        "judge": decision.get("judge"),
        "revision": decision.get("revision"),
        "keyword": KEYWORD,
    }


def judge_once(store, row, transition, judge_fn):
    events = store.setdefault("events", [])
    stats = store.setdefault("_stats", {"fresh": 0, "hits": 0})

    value_hash = input_hash(row, transition)
    cached = next(
        (event for event in events if event.get("input_hash") == value_hash),
        None,
    )
    if cached is not None:
        _increment(stats, "hits")
        _refresh_summary(store)
        return cached

    decision = judge_fn(row, transition)
    event = _build_event(row, transition, value_hash, decision)
    events.append(event)
    _increment(stats, "fresh")
    _refresh_summary(store)
    return event


def _ensure_schema(conn):
    for statement in _SCHEMA_STATEMENTS:
        conn.execute(statement)


def _json_field(value):
    if isinstance(value, str):
        return value
    return json.dumps([] if value is None else value, ensure_ascii=False)


def _event_values(event):
    return (
        event.get("event_id"),
        event.get("row_id"),
        event.get("gate"),
        event.get("transition"),
        event.get("input_hash"),
        event.get("verdict"),
        _json_field(event.get("codes")),
        _json_field(event.get("input_refs")),
        event.get("judge"),
        event.get("revision"),
        event.get("keyword", KEYWORD),
    )


def append_sqlite(path, events):
    parent = os.path.dirname(os.path.abspath(path))
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)

    if isinstance(events, dict):
        events = [events]

    conn = sqlite3.connect(path)
    try:
        _ensure_schema(conn)
        inserted = 0
        for event in events:
            cursor = conn.execute(_INSERT_SQL, _event_values(event))
            inserted += max(cursor.rowcount or 0, 0)
        conn.commit()
        return inserted
    finally:
        conn.close()


def _reconcile_result(local, bridge, matched, only_local, only_bridge, conflict, verdict):
    return {
        "local": local,
        "bridge": bridge,
        "matched": matched,
        "only_local": only_local,
        "only_bridge": only_bridge,
        "conflict": conflict,
        "verdict": verdict,
    }


def reconcile_counts(local_ids, bridge_ids):
    local_list = list(local_ids or [])
    if bridge_ids is None:
        return _reconcile_result(
            len(local_list), None, None, None, None, [], "UNKNOWN"
        )

    bridge_list = list(bridge_ids)
    local_set = set(local_list)
    bridge_set = set(bridge_list)
    only_local = local_set - bridge_set
    only_bridge = bridge_set - local_set
    conflict = sorted(only_local | only_bridge)
    return _reconcile_result(
        len(local_list),
        len(bridge_list),
        len(local_set & bridge_set),
        len(only_local),
        len(only_bridge),
        conflict,
        "DRIFT" if conflict else "OK",
    )
