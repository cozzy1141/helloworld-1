"""keeper_gate_events append-only adjudication store (db-hub-gate-events)."""
import sqlite3

class GateEventStore:
    def __init__(self, db_path):
        self.db_path = db_path
        con = sqlite3.connect(db_path)
        con.execute("CREATE TABLE IF NOT EXISTS keeper_gate_events(event_id TEXT PRIMARY KEY, input_hash TEXT UNIQUE, verdict TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)")
        con.execute("CREATE TRIGGER IF NOT EXISTS keeper_gate_events_no_update BEFORE UPDATE ON keeper_gate_events BEGIN SELECT RAISE(ABORT,'append-only'); END")
        con.execute("CREATE TRIGGER IF NOT EXISTS keeper_gate_events_no_delete BEFORE DELETE ON keeper_gate_events BEGIN SELECT RAISE(ABORT,'append-only'); END")
        con.commit(); con.close()
    def count(self):
        con = sqlite3.connect(self.db_path)
        n = con.execute("SELECT COUNT(*) FROM keeper_gate_events").fetchone()[0]
        con.close(); return n
    def read_verdict(self, input_hash):
        con = sqlite3.connect(self.db_path)
        row = con.execute("SELECT verdict FROM keeper_gate_events WHERE input_hash=?", (input_hash,)).fetchone()
        con.close(); return row[0] if row else None
    def adjudicate_once(self, event_id, input_hash, verdict):
        existing = self.read_verdict(input_hash)
        if existing is not None:
            return {"verdict": existing, "reused": True, "log": f"keeper_gate_event_applied reused event_id={event_id} verdict={existing}"}
        con = sqlite3.connect(self.db_path)
        con.execute("INSERT OR IGNORE INTO keeper_gate_events(event_id,input_hash,verdict) VALUES(?,?,?)", (event_id, input_hash, verdict))
        con.commit(); con.close()
        return {"verdict": verdict, "reused": False, "log": f"keeper_gate_event_applied event_id={event_id} verdict={verdict}"}
    def reconcile_cache(self, cache):
        out = dict(cache)
        for h in list(out):
            v = self.read_verdict(h)
            if v is not None: out[h] = v
        return out
    def report(self):
        con = sqlite3.connect(self.db_path)
        rows = con.execute("SELECT event_id,verdict FROM keeper_gate_events ORDER BY created_at,event_id").fetchall()
        con.close()
        if not rows: return "gate_events: none"
        return " ".join(f"keeper_gate_event_applied event_id={e} verdict={v}" for e, v in rows)

def adjudicate_once(store, event_id, input_hash, verdict):
    return store.adjudicate_once(event_id, input_hash, verdict)
def read_verdict(store, input_hash):
    return store.read_verdict(input_hash)
