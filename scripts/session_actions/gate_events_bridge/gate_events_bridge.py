"""Gate events bridge: append-only event identity, judge-once cache, SQLite store, reconciliation."""
import hashlib
import json
import os
import sqlite3

KEYWORD = "keeper_gate_events_bridge"


def event_id(row_id, gate, transition, value_hash):
    payload = f"{row_id}|{gate}|{transition}|{value_hash}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def input_hash(row, transition):
    canonical = json.dumps(
        {"row": row, "transition": transition},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _summary(store):
    events = store.get("events", [])
    stats = store.get("_stats", {})
    pass_count = sum(1 for e in events if e.get("verdict") == "pass")
    block_count = sum(1 for e in events if e.get("verdict") == "block")
    exempt_count = sum(1 for e in events if e.get("verdict") == "exempt")
    return (
        "gate_events 判=%d 复用=%d 过=%d 拦=%d 豁免=%d 总=%d"
        % (
            stats.get("fresh", 0),
            stats.get("hits", 0),
            pass_count,
            block_count,
            exempt_count,
            len(events),
        )
    )


def judge_once(store, row, transition, judge_fn):
    events = store.setdefault("events", [])
    stats = store.setdefault("_stats", {"fresh": 0, "hits": 0})

    value_hash = input_hash(row, transition)
    for event in events:
        if event.get("input_hash") == value_hash:
            stats["hits"] = stats.get("hits", 0) + 1
            store["summary"] = _summary(store)
            return event

    decision = judge_fn(row, transition)
    gate = row.get("gate") or "green"
    row_id = row.get("id")
    event = {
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
    events.append(event)
    stats["fresh"] = stats.get("fresh", 0) + 1
    store["summary"] = _summary(store)
    return event


def _ensure_schema(conn):
    conn.execute(
        """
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
    )
    conn.execute(
        """
        CREATE TRIGGER IF NOT EXISTS keeper_gate_events_no_update
        BEFORE UPDATE ON keeper_gate_events
        BEGIN
            SELECT RAISE(ABORT, 'keeper_gate_events is append-only');
        END
        """
    )
    conn.execute(
        """
        CREATE TRIGGER IF NOT EXISTS keeper_gate_events_no_delete
        BEFORE DELETE ON keeper_gate_events
        BEGIN
            SELECT RAISE(ABORT, 'keeper_gate_events is append-only');
        END
        """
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
            codes = event.get("codes")
            if not isinstance(codes, str):
                codes = json.dumps(codes if codes is not None else [], ensure_ascii=False)
            input_refs = event.get("input_refs")
            if not isinstance(input_refs, str):
                input_refs = json.dumps(
                    input_refs if input_refs is not None else [], ensure_ascii=False
                )
            cursor = conn.execute(
                """
                INSERT OR IGNORE INTO keeper_gate_events (
                    event_id, row_id, gate, transition, input_hash, verdict,
                    codes, input_refs, judge, revision, keyword
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    event.get("event_id"),
                    event.get("row_id"),
                    event.get("gate"),
                    event.get("transition"),
                    event.get("input_hash"),
                    event.get("verdict"),
                    codes,
                    input_refs,
                    event.get("judge"),
                    event.get("revision"),
                    event.get("keyword", KEYWORD),
                ),
            )
            inserted += cursor.rowcount if cursor.rowcount and cursor.rowcount > 0 else 0
        conn.commit()
        return inserted
    finally:
        conn.close()


def reconcile_counts(local_ids, bridge_ids):
    local_list = list(local_ids or [])
    if bridge_ids is None:
        return {
            "local": len(local_list),
            "bridge": None,
            "matched": None,
            "only_local": None,
            "only_bridge": None,
            "conflict": [],
            "verdict": "UNKNOWN",
        }

    bridge_list = list(bridge_ids)
    local_set = set(local_list)
    bridge_set = set(bridge_list)
    matched_set = local_set & bridge_set
    only_local_set = local_set - bridge_set
    only_bridge_set = bridge_set - local_set
    conflict = sorted(only_local_set | only_bridge_set)
    verdict = "OK" if not conflict else "DRIFT"
    return {
        "local": len(local_list),
        "bridge": len(bridge_list),
        "matched": len(matched_set),
        "only_local": len(only_local_set),
        "only_bridge": len(only_bridge_set),
        "conflict": conflict,
        "verdict": verdict,
    }
