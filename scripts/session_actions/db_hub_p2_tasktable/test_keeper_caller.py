import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from keeper_caller import keeper_tick_tasktable

class TestKeeperCaller(unittest.TestCase):
    def test_tick_switches_to_db_and_emits(self):
        r = keeper_tick_tasktable({"a": {"id": "a"}}, epoch=2)
        self.assertTrue(r["ok"])
        self.assertEqual(r["truth_source"], "db")
        self.assertIn("tasktable_epoch_fence", r["keywords"])
    def test_tick_degraded_snapshot(self):
        r = keeper_tick_tasktable({"a": {}}, epoch=2, db_available=False)
        self.assertEqual(r["truth_source"], "snapshot")
        self.assertIn("snapshot_degraded", r["keywords"])

if __name__ == "__main__":
    unittest.main()
