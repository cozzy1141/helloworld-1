"""Usage ledger + quota direction (reuse-7).

Canonical semantics: daemon quota_percent = REMAINING percent
(protocol_muse.rs rem_pct = 100 - used). All consumers convert once here:
used = 100 - remaining; circuit break used>=90 <=> remaining<=10.
Missing quota is None/UNKNOWN, never 0.
"""
import sqlite3

USED_CIRCUIT_BREAK = 90

def quota_used_percent(remaining):
    return None if remaining is None else max(0, min(100, 100 - remaining))

def quota_blocked(remaining):
    used = quota_used_percent(remaining)
    return used is not None and used >= USED_CIRCUIT_BREAK

class UsageLedger:
    """Append-only: usage_event (flow) + quota_snapshot (stock), never mixed."""
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS usage_event(
          event_id TEXT PRIMARY KEY, provider TEXT, subject TEXT,
          tokens INTEGER, ts INTEGER);
        CREATE TABLE IF NOT EXISTS quota_snapshot(
          subject TEXT, remaining_percent INTEGER, ts INTEGER);
        """)
    def record_event(self, event_id, provider, subject, tokens, ts):
        self.db.execute("INSERT OR IGNORE INTO usage_event VALUES(?,?,?,?,?)",
                        (event_id, provider, subject, tokens, ts)); self.db.commit()
    def record_snapshot(self, subject, remaining, ts):
        self.db.execute("INSERT INTO quota_snapshot VALUES(?,?,?)",
                        (subject, remaining, ts)); self.db.commit()
    def summary(self, provider):
        n, missing, total = self.db.execute(
            "SELECT COUNT(*), SUM(tokens IS NULL), SUM(tokens) FROM usage_event WHERE provider=?",
            (provider,)).fetchone()
        return {"events": n, "events_missing": missing or 0,
                "tokens_total": total if not missing else None}  # missing != 0
    def latest_quota(self, subject, now, ttl=900):
        row = self.db.execute(
            "SELECT remaining_percent, ts FROM quota_snapshot WHERE subject=? ORDER BY ts DESC LIMIT 1",
            (subject,)).fetchone()
        if not row or now - row[1] > ttl:
            return {"state": "UNKNOWN", "used_percent": None}
        return {"state": "OK", "remaining_percent": row[0],
                "used_percent": quota_used_percent(row[0]),
                "blocked": quota_blocked(row[0])}
