#!/usr/bin/env python3
import json, subprocess, sys, unittest
from cnb_budget import judge

class CnbBudgetTest(unittest.TestCase):
    def test_current_state_about_four_trains(self):
        r = judge({"used_core_hours": 150.8, "limit_core_hours": 160,
                   "per_train_core_hours_estimate": 2.0, "pending_trains": 1})
        self.assertEqual(r["verdict"], "allow")
        self.assertEqual(r["affordable_trains_estimate"], 4)
        self.assertTrue(r["estimate"])

    def test_alert_under_two_trains(self):
        r = judge({"used_core_hours": 157.0, "limit_core_hours": 160,
                   "per_train_core_hours_estimate": 2.0, "pending_trains": 1})
        self.assertEqual(r["verdict"], "alert")
        self.assertTrue(r["lease_side_build_recommended"])

    def test_stop_under_one_train(self):
        r = judge({"used_core_hours": 159.0, "limit_core_hours": 160,
                   "per_train_core_hours_estimate": 2.0, "pending_trains": 1})
        self.assertEqual(r["verdict"], "stop")
        self.assertTrue(r["lease_side_build_recommended"])

    def test_pending_exceeds_affordable(self):
        r = judge({"used_core_hours": 150.8, "limit_core_hours": 160,
                   "per_train_core_hours_estimate": 2.0, "pending_trains": 6})
        self.assertEqual(r["verdict"], "alert")
        self.assertEqual(r["shortfall_trains_estimate"], 2)

    def test_missing_unknown(self):
        r = judge({"used_core_hours": 150.8})
        self.assertEqual(r["verdict"], "unknown")

    def test_cli(self):
        p = subprocess.run([sys.executable, "cnb_budget.py"], input=json.dumps(
            {"used_core_hours": 159, "limit_core_hours": 160,
             "per_train_core_hours_estimate": 2, "pending_trains": 1}),
            capture_output=True, text=True)
        self.assertEqual(p.returncode, 1)
        self.assertEqual(json.loads(p.stdout)["verdict"], "stop")

if __name__ == "__main__":
    unittest.main()
