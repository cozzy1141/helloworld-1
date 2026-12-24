import unittest
from deadline_runner import evaluate, CHECKPOINTS

class TestDeadlineRunner(unittest.TestCase):
    def test_pending_far(self):
        r = evaluate("2026-12-25T06:25:00+08:00")
        by = {c["id"]: c for c in r["checkpoints"]}
        self.assertEqual(by["instabox-cred"]["state"], "pending")
        self.assertGreater(by["instabox-cred"]["minutes_left"], 120)
    def test_imminent_within_2h(self):
        r = evaluate("2026-12-25T10:30:00+08:00")
        by = {c["id"]: c for c in r["checkpoints"]}
        self.assertEqual(by["trunk-ruling"]["state"], "imminent")
        self.assertEqual(by["instabox-final"]["state"], "pending")
    def test_overdue_after_noon(self):
        r = evaluate("2026-12-25T12:30:00+08:00")
        by = {c["id"]: c for c in r["checkpoints"]}
        for cid in ("instabox-cred","trunk-ruling","branch-readback","channel-readback"):
            self.assertEqual(by[cid]["state"], "overdue", cid)
            self.assertLess(by[cid]["minutes_left"], 0)
        self.assertEqual(r["overdue_count"], 4)
    def test_all_overdue_after_18(self):
        r = evaluate("2026-12-25T18:30:00+08:00")
        self.assertEqual(r["overdue_count"], len(CHECKPOINTS))
        self.assertEqual(r["rc"], 1)
    def test_actions_have_owner_and_criteria(self):
        r = evaluate("2026-12-25T06:25:00+08:00")
        for c in r["checkpoints"]:
            self.assertTrue(c["owner"] and c["action"] and c["criteria"], c["id"])
    def test_rc_zero_before_noon(self):
        self.assertEqual(evaluate("2026-12-25T06:25:00+08:00")["rc"], 0)

if __name__ == "__main__":
    unittest.main()
