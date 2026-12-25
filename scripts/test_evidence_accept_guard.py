import copy, unittest
from evidence_accept_guard import evaluate

GOOD = {
 "deployed_at": "2026-12-25T09:00:00+08:00",
 "window": {"start": "2026-12-25T09:05:00+08:00", "end": "2026-12-25T09:35:00+08:00"},
 "normal_write": {"attempts": 20, "ok": 20, "alert_lines": 0, "state_ok_true": 20},
 "write_failure_drill": {"attempts": 3, "alert_lines": 3, "state_ok_false": 3,
   "exceptions_propagated": 0, "bootstrap_continued": True},
 "alert_channel_failure_drill": {"attempts": 2, "state_ok_false": 2,
   "exceptions_propagated": 0, "bootstrap_continued": True},
 "alert_lines_sample": [
   "__EVIDENCE_LINE_WRITE_FAILED__ path=/no/such/dir/evidence.line error=FileNotFoundError(2, 'No such file or directory')"],
}

class T(unittest.TestCase):
    def ev(self, mut=None):
        e = copy.deepcopy(GOOD)
        if mut: mut(e)
        return evaluate(e)
    def test_good_passes(self):
        ok, fails = self.ev(); self.assertTrue(ok, fails)
    def test_missing_evidence_red(self):
        ok, _ = evaluate({}); self.assertFalse(ok)
    def test_window_before_deploy_red(self):
        ok, _ = self.ev(lambda e: e["window"].update(start="2026-12-25T08:00:00+08:00"))
        self.assertFalse(ok)
    def test_false_alarm_red(self):
        ok, _ = self.ev(lambda e: e["normal_write"].update(alert_lines=1))
        self.assertFalse(ok)
    def test_normal_write_not_all_ok_red(self):
        ok, _ = self.ev(lambda e: e["normal_write"].update(ok=19))
        self.assertFalse(ok)
    def test_failure_alert_missing_red(self):
        ok, _ = self.ev(lambda e: e["write_failure_drill"].update(alert_lines=2))
        self.assertFalse(ok)
    def test_state_not_false_red(self):
        ok, _ = self.ev(lambda e: e["write_failure_drill"].update(state_ok_false=0))
        self.assertFalse(ok)
    def test_exception_propagated_red(self):
        ok, _ = self.ev(lambda e: e["write_failure_drill"].update(exceptions_propagated=1))
        self.assertFalse(ok)
    def test_alert_channel_exception_propagated_red(self):
        ok, _ = self.ev(lambda e: e["alert_channel_failure_drill"].update(exceptions_propagated=1))
        self.assertFalse(ok)
    def test_bootstrap_killed_red(self):
        ok, _ = self.ev(lambda e: e["alert_channel_failure_drill"].update(bootstrap_continued=False))
        self.assertFalse(ok)
    def test_alert_sample_not_parseable_red(self):
        ok, _ = self.ev(lambda e: e.update(alert_lines_sample=["write failed somewhere"]))
        self.assertFalse(ok)
    def test_no_drill_red(self):
        ok, _ = self.ev(lambda e: e["write_failure_drill"].update(attempts=0, alert_lines=0, state_ok_false=0))
        self.assertFalse(ok)

if __name__ == "__main__": unittest.main()
