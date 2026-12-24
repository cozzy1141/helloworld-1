import unittest
from transition_kernel import check_trains

BASE = dict(train_id="t1", candidate_sha="abc", merged_sha="abc",
            build_digest="sha256:d1", canary_digest="sha256:d1",
            deployed_sha="abc", canary_verdict="PASS", flags_enabled=True)

class TestKernel(unittest.TestCase):
    def test_consistent_pass(self):
        r = check_trains([BASE]); self.assertEqual(r["rc"], 0)
        self.assertEqual(r["trains"][0]["verdict"], "PASS")
    def test_sha_mismatch_fail(self):
        r = check_trains([dict(BASE, deployed_sha="xyz")])
        self.assertEqual(r["rc"], 1); self.assertTrue(r["trains"][0]["violations"])
    def test_digest_mismatch_fail(self):
        r = check_trains([dict(BASE, canary_digest="sha256:d2")])
        self.assertEqual(r["rc"], 1)
    def test_enable_before_deploy_fail(self):
        r = check_trains([dict(BASE, deployed_sha=None)])
        self.assertEqual(r["rc"], 1)
    def test_enable_without_canary_pass_fail(self):
        r = check_trains([dict(BASE, canary_verdict="FAIL")])
        self.assertEqual(r["rc"], 1)
    def test_missing_digest_unknown(self):
        r = check_trains([dict(BASE, build_digest=None, flags_enabled=False)])
        self.assertEqual(r["rc"], 3)
        self.assertEqual(r["trains"][0]["verdict"], "UNKNOWN")
    def test_empty_unknown(self):
        self.assertEqual(check_trains([])["rc"], 3)
    def test_not_yet_deployed_no_enable_pass(self):
        r = check_trains([dict(BASE, deployed_sha=None, flags_enabled=False,
                               canary_verdict=None)])
        self.assertEqual(r["rc"], 0)

if __name__ == "__main__":
    unittest.main()
