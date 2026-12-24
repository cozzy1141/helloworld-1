import unittest
from trace_gate import evaluate


def span(tid, sid, parent, stage, start, end, status="ok"):
    return {"trace_id": tid, "span_id": sid, "parent_span_id": parent,
            "stage": stage, "ts_start": start, "ts_end": end, "status": status}


def good_trace(tid="t1", base=0):
    return [
        span(tid, "root", None, "dispatch", base, base + 100),
        span(tid, "s1", "root", "spawn", base + 10, base + 40),
        span(tid, "s2", "root", "settle", base + 50, base + 90),
    ]


class TraceGateTest(unittest.TestCase):
    def test_closed_pass(self):
        r = evaluate(good_trace())
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], 0)
        self.assertEqual(r["metrics"]["trace_complete_rate"], 1.0)
        self.assertEqual(r["metrics"]["broken_chain_count"], 0)

    def test_orphan_broken_chain(self):
        rows = good_trace() + [span("t1", "x", "missing-parent", "run", 20, 30)]
        r = evaluate(rows)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["rc"], 1)
        self.assertGreaterEqual(r["metrics"]["broken_chain_count"], 1)

    def test_no_root_broken(self):
        rows = [span("t1", "s1", "ghost", "spawn", 0, 10),
                span("t1", "s2", "s1", "settle", 10, 20)]
        r = evaluate(rows)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertGreaterEqual(r["metrics"]["broken_chain_count"], 1)

    def test_missing_stage_incomplete(self):
        rows = [span("t1", "root", None, "dispatch", 0, 100),
                span("t1", "s1", "root", "spawn", 10, 40)]
        r = evaluate(rows)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["metrics"]["missing_stage_count"], 1)  # settle
        self.assertEqual(r["metrics"]["trace_complete_rate"], 0.0)

    def test_custom_required_stages(self):
        r = evaluate(good_trace(), required_stages=["dispatch", "spawn"])
        self.assertEqual(r["verdict"], "PASS")

    def test_time_inversion(self):
        rows = good_trace()
        rows[1] = span("t1", "s1", "root", "spawn", 40, 10)  # end<start
        r = evaluate(rows)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertGreaterEqual(r["metrics"]["time_violation_count"], 1)

    def test_child_outside_parent(self):
        rows = good_trace()
        rows[2] = span("t1", "s2", "root", "settle", 50, 500)  # beyond root end
        r = evaluate(rows)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertGreaterEqual(r["metrics"]["time_violation_count"], 1)

    def test_five_metrics_values(self):
        rows = good_trace("t1", 0) + good_trace("t2", 200)
        # t2 durations same shape; add a missing-field row
        rows.append({"trace_id": "t3", "span_id": "bad"})
        r = evaluate(rows)
        m = r["metrics"]
        self.assertEqual(m["trace_count"], 2)
        self.assertEqual(m["trace_complete_rate"], 1.0)
        self.assertEqual(m["broken_chain_count"], 0)
        self.assertEqual(m["missing_stage_count"], 0)
        # durations: root100, spawn30, settle40 x2 -> sorted [30,30,40,40,100,100]
        self.assertEqual(m["stage_duration_p50"], 40)
        self.assertEqual(m["stage_duration_p95"], 100)
        self.assertAlmostEqual(m["unknown_ratio"], 1 / 7, places=3)

    def test_empty_unknown(self):
        r = evaluate([])
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)

    def test_all_missing_fields_unknown_not_zero(self):
        r = evaluate([{"trace_id": "t1"}, {"span_id": "x"}])
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)
        self.assertEqual(r["metrics"]["unknown_ratio"], 1.0)
        self.assertIsNone(r["metrics"]["trace_complete_rate"])


if __name__ == "__main__":
    unittest.main()
