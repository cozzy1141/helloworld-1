#!/usr/bin/env python3
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent / "u2-cred-bytes-20261225-0355"))

from cred_events_adapter import SchemaError, adapt_rows, export_rows  # noqa: E402
import cred_bytes_report  # noqa: E402

# True cred_events columns (internal/credevents/schema.go v1+v4):
# id,event_id,ts(ms),actor,event,entry,kind,capability_id,trace,session_id,
# lane_id,lease_id,backend,repo,ref,op,scope,grant_type,target_ref,decision,
# code,result,reason,detail,metadata_json,bytes_in,bytes_out
def row(**kw):
    base = dict(event_id="e1", ts=1_700_000_000_000, event="use.git", repo="a/b",
                session_id="s1", lane_id="l1", op="fetch", decision="allow",
                code="", result="ok", reason="", bytes_in=0, bytes_out=100)
    base.update(kw)
    return base


class AdaptTest(unittest.TestCase):
    def test_mapping_ms_to_seconds_and_fields(self):
        out = adapt_rows([row()])
        self.assertEqual(out[0]["ts"], 1_700_000_000.0)
        self.assertEqual(out[0]["op"], "fetch")
        self.assertEqual(out[0]["bytes_out"], 100)
        self.assertEqual(out[0]["session_id"], "s1")
        self.assertIsNone(out[0]["deny_reason"])

    def test_deny_from_decision_code(self):
        out = adapt_rows([row(decision="deny", code="token-missing", op="")])
        self.assertEqual(out[0]["deny_reason"], "token-missing")
        out2 = adapt_rows([row(decision="", result="denied", code="scope")])
        self.assertEqual(out2[0]["deny_reason"], "scope")

    def test_missing_column_raises_not_zero(self):
        bad = row(); del bad["bytes_out"]
        with self.assertRaises(SchemaError):
            adapt_rows([bad])
        bad2 = row(); del bad2["ts"]
        with self.assertRaises(SchemaError):
            adapt_rows([bad2])

    def test_empty_session_becomes_none(self):
        out = adapt_rows([row(session_id="", repo="")])
        self.assertIsNone(out[0]["session_id"])
        self.assertIsNone(out[0]["repo"])


class ExportTest(unittest.TestCase):
    def _db(self, rows):
        f = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        con = sqlite3.connect(f.name)
        con.execute("CREATE TABLE cred_events (event_id TEXT, ts INTEGER, event TEXT,"
                    " repo TEXT, session_id TEXT, lane_id TEXT, op TEXT, decision TEXT,"
                    " code TEXT, result TEXT, reason TEXT, bytes_in INTEGER, bytes_out INTEGER)")
        for r in rows:
            con.execute("INSERT INTO cred_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        [r[k] for k in ("event_id","ts","event","repo","session_id","lane_id",
                                        "op","decision","code","result","reason","bytes_in","bytes_out")])
        con.commit(); con.close()
        return f.name

    def test_window_filter(self):
        now_ms = 1_700_000_000_000
        db = self._db([row(event_id="new", ts=now_ms),
                       row(event_id="old", ts=now_ms - 3 * 3600_000)])
        out = export_rows(db, hours=1, now_ms=now_ms)
        self.assertEqual([r["event_id"] for r in out], ["new"])

    def test_missing_table_raises(self):
        f = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        sqlite3.connect(f.name).close()
        with self.assertRaises(SchemaError):
            export_rows(f.name, hours=1, now_ms=1_700_000_000_000)

    def test_end_to_end_verdict(self):
        now_ms = 1_700_000_000_000
        rows = [row(event_id=f"d{i}", ts=now_ms - i * 1000, decision="deny",
                    code="token-missing", op="", bytes_out=0) for i in range(200)]
        rows.append(row(event_id="ok", ts=now_ms - 3600_000))
        db = self._db(rows)
        adapted = adapt_rows(export_rows(db, hours=2, now_ms=now_ms))
        report = cred_bytes_report.build_report(adapted)
        self.assertEqual(report["token_missing_rows"], 200)
        self.assertEqual(report["verdict"], "alert")


if __name__ == "__main__":
    unittest.main()
