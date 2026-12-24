import unittest
from binary_judge import judge

FULL = {
    "instabox": {"shadow_deployed": True, "provider_merged": True,
                 "cred_ref": "cred://cloud/instabox", "cred_probe_status": 200,
                 "session_registered": True, "clone_push_ok": True,
                 "decision_log_row": True},
    "routing": {"sched_dynamic_pools": ["colab"], "dyn_applied_row": True,
                "route_decision_row": True, "single_pool_only": True},
    "dash_db": {"applied": True, "diff_converged": True,
                "per_pool_reconciled": True, "transcripts_status": "ok",
                "transcripts_live": 3, "colab_cred_db_row": True},
}

class BinaryJudgeTest(unittest.TestCase):
    def test_all_pass(self):
        r = judge(FULL)
        self.assertEqual(r["rc"], 0)
        self.assertTrue(all(v["verdict"] == "PASS" for v in r["items"].values()))

    def test_missing_fields_unknown_not_pass(self):
        r = judge({"instabox": {}, "routing": {}, "dash_db": {}})
        self.assertEqual(r["rc"], 3)
        self.assertTrue(all(v["verdict"] == "UNKNOWN" for v in r["items"].values()))
        self.assertTrue(all(v["missing"] for v in r["items"].values()))

    def test_explicit_false_fail(self):
        ev = {k: dict(v) for k, v in FULL.items()}
        ev["routing"]["dyn_applied_row"] = False
        r = judge(ev)
        self.assertEqual(r["items"]["routing"]["verdict"], "FAIL")
        self.assertEqual(r["rc"], 1)

    def test_plaintext_key_fail(self):
        ev = {k: dict(v) for k, v in FULL.items()}
        ev["instabox"]["api_key"] = "secret"
        r = judge(ev)
        self.assertEqual(r["items"]["instabox"]["verdict"], "FAIL")

    def test_wrong_cred_ref_fail(self):
        ev = {k: dict(v) for k, v in FULL.items()}
        ev["instabox"]["cred_ref"] = "cred://cloud/other"
        self.assertEqual(judge(ev)["items"]["instabox"]["verdict"], "FAIL")

    def test_dash_live_zero_fail(self):
        ev = {k: dict(v) for k, v in FULL.items()}
        ev["dash_db"]["transcripts_live"] = 0
        self.assertEqual(judge(ev)["items"]["dash_db"]["verdict"], "FAIL")

    def test_deadline_turns_unknown_to_fail(self):
        r = judge({"instabox": {}, "routing": {}, "dash_db": {}},
                  now="2026-12-25T18:00:00+08:00")
        self.assertEqual(r["rc"], 1)
        self.assertTrue(all(v["verdict"] == "FAIL" for v in r["items"].values()))

    def test_empty_input_unknown(self):
        self.assertEqual(judge({})["rc"], 3)
        self.assertEqual(judge(None)["rc"], 3)

if __name__ == "__main__":
    unittest.main()
