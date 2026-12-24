import unittest

from task_sm import validate


def ev(task, attempt, frm, to, ts, **kw):
    d = {"task_id": task, "attempt_id": attempt, "from": frm, "to": to, "ts": ts}
    d.update(kw)
    return d


def types(result):
    return {v["type"] for v in result["violations"]}


class TaskSmTest(unittest.TestCase):
    def test_legal_full_chain_pass(self):
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "running", 10),
            ev("t1", 1, "running", "parked", 20),
            ev("t1", 1, "parked", "running", 30),
            ev("t1", 1, "running", "settled", 40),
            ev("t1", 1, "settled", "merged", 50),
            ev("t1", 1, "merged", "deployed", 60),
            ev("t1", 1, "deployed", "done", 70),
        ]
        r = validate(events, now=100)
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], 0)
        self.assertEqual(r["violations"], [])

    def test_illegal_jump_rejected(self):
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "done", 10),  # 跳过 running/settled/merged/deployed
        ]
        r = validate(events, now=20)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["rc"], 1)
        self.assertIn("illegal_transition", types(r))

    def test_freeze_no_successor(self):
        # settled 后超时未 merged 且无 successor attempt
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "running", 10),
            ev("t1", 1, "running", "settled", 20),
        ]
        r = validate(events, now=20 + 7200, settle_ttl=3600)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertIn("freeze_no_successor", types(r))

    def test_freeze_with_successor_ok(self):
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "running", 10),
            ev("t1", 1, "running", "settled", 20),
            ev("t1", 2, "settled", "running", 30),  # successor attempt 接手
            ev("t1", 2, "running", "settled", 40),
            ev("t1", 2, "settled", "merged", 50),
        ]
        r = validate(events, now=20 + 7200, settle_ttl=3600)
        self.assertNotIn("freeze_no_successor", types(r))

    def test_expiry_not_transitioned(self):
        # running 无心跳超 TTL 仍停在 running
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "running", 10),
        ]
        r = validate(events, now=10 + 7200, heartbeat_ttl=1800)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertIn("expiry_not_transitioned", types(r))

    def test_expiry_with_heartbeat_ok(self):
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "running", 10, heartbeat_ts=7000),
        ]
        r = validate(events, now=7210, heartbeat_ttl=1800)
        self.assertNotIn("expiry_not_transitioned", types(r))

    def test_reconciliation_imbalance_attempt_gap(self):
        # attempt 序号 1 -> 3，丢了 attempt 2
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "running", 10),
            ev("t1", 1, "running", "settled", 20),
            ev("t1", 3, "settled", "running", 30),
        ]
        r = validate(events, now=40)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertIn("imbalance", types(r))

    def test_reconciliation_duplicate_terminal(self):
        events = [
            ev("t1", 1, None, "pending", 0),
            ev("t1", 1, "pending", "running", 10),
            ev("t1", 1, "running", "settled", 20),
            ev("t1", 1, "settled", "merged", 30),
            ev("t1", 1, "merged", "deployed", 40),
            ev("t1", 1, "deployed", "done", 50),
            ev("t1", 1, "done", "dead_letter", 60),
        ]
        r = validate(events, now=70)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertTrue(types(r) & {"duplicate_terminal", "illegal_transition", "after_terminal"})

    def test_empty_unknown(self):
        r = validate([], now=100)
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)


if __name__ == "__main__":
    unittest.main()
