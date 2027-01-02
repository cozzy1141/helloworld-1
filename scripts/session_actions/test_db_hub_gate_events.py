import os, sqlite3, sys, tempfile, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__),"db_hub_gate_events"))
from db_hub_gate_events import GateEventStore, adjudicate_once, read_verdict

class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(); self.db = os.path.join(self.d, "g.db")
        self.s = GateEventStore(self.db)
    def test_s1(self):
        r = adjudicate_once(self.s, event_id="e1", input_hash="h1", verdict="pass")
        self.assertEqual(read_verdict(self.s, "h1"), "pass")
        self.assertIn("keeper_gate_event_applied", r["log"])
    def test_s2_reuse(self):
        adjudicate_once(self.s, event_id="e1", input_hash="h1", verdict="pass")
        r = adjudicate_once(self.s, event_id="e2", input_hash="h1", verdict="fail")
        self.assertTrue(r["reused"]); self.assertEqual(r["verdict"], "pass")
        self.assertEqual(self.s.count(), 1)
    def test_s3_append_only(self):
        adjudicate_once(self.s, event_id="e1", input_hash="h1", verdict="pass")
        con = sqlite3.connect(self.db)
        with self.assertRaises(sqlite3.Error):
            con.execute("UPDATE keeper_gate_events SET verdict='fail'"); con.commit()
        with self.assertRaises(sqlite3.Error):
            con.execute("DELETE FROM keeper_gate_events"); con.commit()
        self.assertEqual(read_verdict(self.s, "h1"), "pass")
    def test_s4_wiring_read_db(self):
        adjudicate_once(self.s, event_id="e1", input_hash="h1", verdict="pass")
        self.assertEqual(GateEventStore(self.db).read_verdict("h1"), "pass")
    def test_s5_cache_db_wins(self):
        adjudicate_once(self.s, event_id="e1", input_hash="h1", verdict="pass")
        cache = {"h1": "fail"}
        self.assertEqual(self.s.reconcile_cache(cache)["h1"], "pass")
    def test_s6_report(self):
        adjudicate_once(self.s, event_id="e1", input_hash="h1", verdict="pass")
        self.assertIn("keeper_gate_event_applied", self.s.report())
        self.assertIn("e1", self.s.report())
    def test_s7_lifecycle(self):
        self.assertIsNone(read_verdict(self.s, "none"))
        adjudicate_once(self.s, event_id="e1", input_hash="h1", verdict="pass")
        self.assertEqual(self.s.count(), 1)
    def test_s8_empty_neutral(self):
        self.assertNotIn("Error", self.s.report())
if __name__ == "__main__": unittest.main()
