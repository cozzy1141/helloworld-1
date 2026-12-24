import unittest
from three_rates_gate import evaluate

NOW = 1_700_000_000

def row(i, merged=True, true_row=True, claimed=True, intake=True, unknown_since=None):
    r = {"session_id": f"s{i}", "settled_ts": NOW - 3600, "grade": "B",
         "merged": merged, "true_row": true_row, "claimed_done": claimed,
         "intake_fields": intake}
    if unknown_since is not None:
        r["unknown_since_ts"] = unknown_since
    return r

class ThreeRatesTest(unittest.TestCase):
    def test_rates_numeric_pass(self):
        rows = [row(i, merged=i < 8, true_row=i < 6, claimed=i < 8) for i in range(10)]
        out = evaluate(rows, NOW)
        self.assertEqual(out["merge_rate"], 0.8)
        self.assertEqual(out["true_row_rate"], 0.75)  # 6/8 merged
        self.assertEqual(out["false_done_rate"], 0.0)
        self.assertEqual(out["intake_rate"], 1.0)
        self.assertEqual(out["verdict"], "PASS")
        self.assertEqual(out["rc"], 0)

    def test_small_sample_null_not_zero(self):
        out = evaluate([row(i) for i in range(5)], NOW)
        self.assertIsNone(out["merge_rate"])
        self.assertIsNone(out["false_done_rate"])
        self.assertEqual(out["verdict"], "UNKNOWN")
        self.assertEqual(out["rc"], 3)

    def test_unknown_over_ttl_alert(self):
        rows = [row(i) for i in range(10)]
        rows[0]["unknown_since_ts"] = NOW - 25 * 3600
        out = evaluate(rows, NOW)
        self.assertEqual(out["verdict"], "ALERT")
        self.assertEqual(out["rc"], 2)
        self.assertEqual([a["session_id"] for a in out["unknown_over_ttl"]], ["s0"])

    def test_false_done_fail(self):
        rows = [row(i, merged=i < 5, true_row=i < 5, claimed=True) for i in range(10)]
        out = evaluate(rows, NOW)
        self.assertEqual(out["false_done_rate"], 0.5)
        self.assertEqual(out["verdict"], "FAIL")
        self.assertEqual(out["rc"], 1)

    def test_low_merge_rate_fail(self):
        rows = [row(i, merged=i < 4, true_row=i < 4, claimed=i < 4) for i in range(10)]
        out = evaluate(rows, NOW)
        self.assertEqual(out["merge_rate"], 0.4)
        self.assertEqual(out["verdict"], "FAIL")

    def test_empty_unknown(self):
        out = evaluate([], NOW)
        self.assertEqual(out["verdict"], "UNKNOWN")
        self.assertEqual(out["rc"], 3)
        self.assertIsNone(out["merge_rate"])

    def test_thresholds_parameterized(self):
        rows = [row(i, merged=i < 4, true_row=i < 4, claimed=i < 4) for i in range(10)]
        out = evaluate(rows, NOW, min_merge_rate=0.3)
        self.assertEqual(out["verdict"], "PASS")

if __name__ == "__main__":
    unittest.main()
