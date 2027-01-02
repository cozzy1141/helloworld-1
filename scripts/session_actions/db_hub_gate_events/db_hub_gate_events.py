"""keeper_gate_events append-only adjudication store (db-hub-gate-events)."""
import sqlite3
from contextlib import closing

_SCHEMA = (
 "CREATE TABLE IF NOT EXISTS keeper_gate_events(event_id TEXT PRIMARY KEY, input_hash TEXT UNIQUE, verdict TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)",
 "CREATE TRIGGER IF NOT EXISTS keeper_gate_events_no_update BEFORE UPDATE ON keeper_gate_events BEGIN SELECT RAISE(ABORT,'append-only'); END",
 "CREATE TRIGGER IF NOT EXISTS keeper_gate_events_no_delete BEFORE DELETE ON keeper_gate_events BEGIN SELECT RAISE(ABORT,'append-only'); END",
)

class GateEventStore:
    def __init__(self, db_path):
        self.db_path = db_path
        with closing(sqlite3.connect(db_path)) as con:
            for stmt in _SCHEMA: con.execute(stmt)
            con.commit()
    def _one(self, sql, args=()):
        with closing(sqlite3.connect(self.db_path)) as con:
            return con.execute(sql, args).fetchone()
    def count(self):
        return self._one("SELECT COUNT(*) FROM keeper_gate_events")[0]
    def read_verdict(self, input_hash):
        row = self._one("SELECT verdict FROM keeper_gate_events WHERE input_hash=?", (input_hash,))
        return row[0] if row else None
    def adjudicate_once(self, event_id, input_hash, verdict):
        existing = self.read_verdict(input_hash)
        reused = existing is not None
        if not reused:
            with closing(sqlite3.connect(self.db_path)) as con:
                con.execute("INSERT OR IGNORE INTO keeper_gate_events(event_id,input_hash,verdict) VALUES(?,?,?)", (event_id, input_hash, verdict))
                con.commit()
            existing = verdict
        return {"verdict": existing, "reused": reused,
                "log": f"keeper_gate_event_applied{' reused' if reused else ''} event_id={event_id} verdict={existing}"}
    def reconcile_cache(self, cache):
        return {h: (self.read_verdict(h) or v) for h, v in cache.items()}
    def report(self):
        with closing(sqlite3.connect(self.db_path)) as con:
            rows = con.execute("SELECT event_id,verdict FROM keeper_gate_events ORDER BY created_at,event_id").fetchall()
        return " ".join(f"keeper_gate_event_applied event_id={e} verdict={v}" for e, v in rows) or "gate_events: none"

def adjudicate_once(store, event_id, input_hash, verdict):
    return store.adjudicate_once(event_id, input_hash, verdict)
def read_verdict(store, input_hash):
    return store.read_verdict(input_hash)
