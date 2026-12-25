import copy, json, subprocess, sys, tempfile, unittest, os
sys.path.insert(0, os.path.dirname(__file__))
from queue_accept_guard import evaluate

GOOD = {
 "deployed_at": "2026-12-25T10:00:00+08:00",
 "window": {"start": "2026-12-25T10:05:00+08:00", "end": "2026-12-25T11:05:00+08:00"},
 "queued_cancel": {"attempts": 2, "cancelled": 2, "propagation_ms_max": 800, "db_state_rows": 2, "notify_events": 2},
 "running_cancel": {"attempts": 1, "cancel_requested_rows": 1, "ack_cancelled": 1, "notify_events": 1, "propagation_ms_max": 3000},
 "idempotency": {"repeat_cancel_attempts": 3, "new_events": 0, "slot_releases_extra": 0},
 "tombstone": {"enqueue_rejected": 1, "claim_rejected": 1, "heartbeat_rejected": 1, "resurrected": 0},
 "slot_release": {"released": 3, "next_claimed": 2, "double_release": 0},
}
def mut(fn):
    e = copy.deepcopy(GOOD); fn(e); return e

class T(unittest.TestCase):
    def test_good(self): self.assertEqual(evaluate(GOOD), [])
    def test_empty_red(self): self.assertTrue(evaluate({}))
    def test_window_before_deploy(self):
        self.assertTrue(evaluate(mut(lambda e: e["window"].update(start="2026-12-25T09:00:00+08:00"))))
    def test_queued_not_cancelled(self):
        self.assertTrue(evaluate(mut(lambda e: e["queued_cancel"].update(cancelled=1))))
    def test_propagation_slow(self):
        self.assertTrue(evaluate(mut(lambda e: e["queued_cancel"].update(propagation_ms_max=60000))))
    def test_running_no_ack(self):
        self.assertTrue(evaluate(mut(lambda e: e["running_cancel"].update(ack_cancelled=0))))
    def test_notify_dup(self):
        self.assertTrue(evaluate(mut(lambda e: e["running_cancel"].update(notify_events=2))))
    def test_idempotency_new_events(self):
        self.assertTrue(evaluate(mut(lambda e: e["idempotency"].update(new_events=1))))
    def test_tombstone_resurrected(self):
        self.assertTrue(evaluate(mut(lambda e: e["tombstone"].update(resurrected=1))))
    def test_tombstone_claim_not_rejected(self):
        self.assertTrue(evaluate(mut(lambda e: e["tombstone"].update(claim_rejected=0))))
    def test_double_release(self):
        self.assertTrue(evaluate(mut(lambda e: e["slot_release"].update(double_release=1))))
    def test_cli_rc(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(GOOD, f); p = f.name
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), "queue_accept_guard.py"), p], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(p, "w") as f: f.write("{bad")
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), "queue_accept_guard.py"), p], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
if __name__ == "__main__": unittest.main()
