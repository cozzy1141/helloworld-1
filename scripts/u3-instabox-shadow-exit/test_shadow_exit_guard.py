import json, subprocess, sys, tempfile, os
import unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shadow_exit_guard import evaluate_flip, evaluate_readback, evaluate_rollback

GOOD = {
  "judge_verdict": "PASS切流",
  "cred_ref": "cred://cloud/instabox",
  "cred_probe_status": 200,
  "provider_merged": True,
  "true_session_rows": {"register": 1, "clone_push": 1, "decision_log": 1},
  "applied_before": False,
}

class FlipGate(unittest.TestCase):
    def test_good_flip_allowed(self):
        ok, reasons = evaluate_flip(GOOD)
        self.assertTrue(ok, reasons)
    def test_each_missing_blocks(self):
        for mutate in [
            lambda e: e.update(judge_verdict="FAIL关闭"),
            lambda e: e.update(cred_probe_status=403),
            lambda e: e.update(cred_ref="cred://other"),
            lambda e: e.update(provider_merged=False),
            lambda e: e["true_session_rows"].update(register=0),
            lambda e: e["true_session_rows"].update(clone_push=0),
            lambda e: e["true_session_rows"].update(decision_log=0),
            lambda e: e.pop("judge_verdict"),
            lambda e: e.update(applied_before=True),
        ]:
            import copy; ev = copy.deepcopy(GOOD); mutate(ev)
            ok, reasons = evaluate_flip(ev)
            self.assertFalse(ok, ev); self.assertTrue(reasons)
    def test_plaintext_key_field_blocks(self):
        import copy; ev = copy.deepcopy(GOOD); ev["api_key"] = "x"
        self.assertFalse(evaluate_flip(ev)[0])

class Readback(unittest.TestCase):
    def test_readback_ok(self):
        ok,_ = evaluate_readback({"applied": True, "candidate_in_routing": True,
            "decision_log_rows_after": 1, "fatal_errors": 0})
        self.assertTrue(ok)
    def test_readback_reds(self):
        for bad in [{"applied": False}, {"applied": True, "candidate_in_routing": False},
                    {"applied": True, "candidate_in_routing": True, "decision_log_rows_after": 0},
                    {"applied": True, "candidate_in_routing": True, "decision_log_rows_after": 1, "fatal_errors": 2}]:
            self.assertFalse(evaluate_readback(bad)[0], bad)

class Rollback(unittest.TestCase):
    def test_rollback_ok(self):
        ok,_ = evaluate_rollback({"applied": False, "candidate_in_routing": False,
            "inflight_sessions_drained": True})
        self.assertTrue(ok)
    def test_rollback_reds(self):
        for bad in [{"applied": True, "candidate_in_routing": False, "inflight_sessions_drained": True},
                    {"applied": False, "candidate_in_routing": True, "inflight_sessions_drained": True},
                    {"applied": False, "candidate_in_routing": False, "inflight_sessions_drained": False}]:
            self.assertFalse(evaluate_rollback(bad)[0], bad)

if __name__ == "__main__":
    unittest.main()
