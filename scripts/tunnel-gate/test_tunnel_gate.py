import unittest

from tunnel_gate import evaluate


def row(sid="s1", full=1000, inc=200, saved=True, rotation=False, missed=0):
    return {
        "session_id": sid,
        "full_bytes": full,
        "incremental_bytes": inc,
        "cursor_saved": saved,
        "rotation_detected": rotation,
        "missed_bytes": missed,
    }


def good_rows(n=10):
    rows = [row(sid=f"s{i}") for i in range(n)]
    rows[0]["rotation_detected"] = True
    return rows


class TunnelGateTest(unittest.TestCase):
    def test_enable_when_all_criteria_met(self):
        verdict, metrics, rc = evaluate(good_rows())
        self.assertEqual(rc, 0)
        self.assertEqual(verdict, "enable")
        self.assertAlmostEqual(metrics["saving_rate"], 0.8)
        self.assertEqual(metrics["missed_bytes"], 0)
        self.assertEqual(metrics["cursor_saved_rate"], 1.0)
        self.assertGreaterEqual(metrics["rotation_samples"], 1)

    def test_missed_bytes_fail(self):
        rows = good_rows()
        rows[3]["missed_bytes"] = 5
        verdict, metrics, rc = evaluate(rows)
        self.assertEqual(rc, 1)
        self.assertEqual(verdict, "no_enable")
        self.assertIn("missed_bytes", metrics["reasons"])

    def test_saving_insufficient_fail(self):
        rows = [row(sid=f"s{i}", full=1000, inc=900) for i in range(10)]
        rows[0]["rotation_detected"] = True
        verdict, metrics, rc = evaluate(rows)
        self.assertEqual(rc, 1)
        self.assertEqual(verdict, "no_enable")
        self.assertIn("saving_rate", metrics["reasons"])

    def test_cursor_not_saved_fail(self):
        rows = good_rows()
        rows[2]["cursor_saved"] = False
        verdict, metrics, rc = evaluate(rows)
        self.assertEqual(rc, 1)
        self.assertEqual(verdict, "no_enable")
        self.assertIn("cursor_saved_rate", metrics["reasons"])

    def test_no_rotation_sample_fail(self):
        rows = [row(sid=f"s{i}") for i in range(10)]
        verdict, metrics, rc = evaluate(rows)
        self.assertEqual(rc, 1)
        self.assertEqual(verdict, "no_enable")
        self.assertIn("rotation_samples", metrics["reasons"])

    def test_insufficient_samples_unknown(self):
        verdict, metrics, rc = evaluate(good_rows(3))
        self.assertEqual(rc, 3)
        self.assertEqual(verdict, "unknown")

    def test_empty_unknown(self):
        verdict, metrics, rc = evaluate([])
        self.assertEqual(rc, 3)
        self.assertEqual(verdict, "unknown")

    def test_missing_field_unknown(self):
        rows = good_rows()
        del rows[0]["missed_bytes"]
        verdict, metrics, rc = evaluate(rows)
        self.assertEqual(rc, 3)
        self.assertEqual(verdict, "unknown")


if __name__ == "__main__":
    unittest.main()
