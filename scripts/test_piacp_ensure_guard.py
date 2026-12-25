import unittest
from piacp_ensure_guard import classify, retry_decision, AlertDedup, evaluate

class TestClassify(unittest.TestCase):
    def test_ok(self):
        self.assertEqual(classify({"ensure_rc":0}), "ok")
    def test_sha_mismatch(self):
        self.assertEqual(classify({"ensure_rc":1,"expected_sha":"a"*64,"actual_sha":"b"*64}), "sha_mismatch")
        self.assertEqual(classify({"ensure_rc":1,"error":"sha256 mismatch for pi-acp-pkg.cjs"}), "sha_mismatch")
    def test_download_failed(self):
        self.assertEqual(classify({"ensure_rc":1,"http_status":403}), "download_failed")
        self.assertEqual(classify({"ensure_rc":1,"error":"connection timeout fetching bundle"}), "download_failed")
    def test_override_conflict(self):
        self.assertEqual(classify({"ensure_rc":1,"override_present":True,"error":"override pins old bundle"}), "override_conflict")
    def test_unknown(self):
        self.assertEqual(classify({"ensure_rc":1,"error":"segfault"}), "unknown")
        self.assertEqual(classify({"ensure_rc":1}), "unknown")

class TestRetry(unittest.TestCase):
    def test_sha_no_retry(self):  # 87次必失败教训: sha不符重试无意义
        self.assertFalse(retry_decision("sha_mismatch", attempt=1)["retry"])
    def test_override_no_retry(self):
        self.assertFalse(retry_decision("override_conflict", attempt=1)["retry"])
    def test_download_retry_capped(self):
        self.assertTrue(retry_decision("download_failed", attempt=1)["retry"])
        self.assertTrue(retry_decision("download_failed", attempt=3)["retry"])
        self.assertFalse(retry_decision("download_failed", attempt=4)["retry"])
    def test_unknown_one_retry(self):
        self.assertTrue(retry_decision("unknown", attempt=1)["retry"])
        self.assertFalse(retry_decision("unknown", attempt=2)["retry"])
    def test_backoff_grows(self):
        self.assertLess(retry_decision("download_failed",1)["backoff_s"],
                        retry_decision("download_failed",3)["backoff_s"])

class TestAlertDedup(unittest.TestCase):
    def test_same_key_suppressed(self):
        d=AlertDedup(window_s=3600)
        self.assertTrue(d.should_alert("sha_mismatch","a"*64, now=0))
        self.assertFalse(d.should_alert("sha_mismatch","a"*64, now=60))
        self.assertEqual(d.suppressed,1)
    def test_new_key_alerts(self):
        d=AlertDedup(window_s=3600)
        d.should_alert("sha_mismatch","a"*64, now=0)
        self.assertTrue(d.should_alert("sha_mismatch","c"*64, now=60))
        self.assertTrue(d.should_alert("download_failed","a"*64, now=60))
    def test_window_expires(self):
        d=AlertDedup(window_s=3600)
        d.should_alert("sha_mismatch","a"*64, now=0)
        self.assertTrue(d.should_alert("sha_mismatch","a"*64, now=3601))

class TestEvaluate(unittest.TestCase):
    def test_storm_flagged(self):  # 同sha不符连发87次必须判红: 重试风暴
        evs=[{"ensure_rc":1,"expected_sha":"a"*64,"actual_sha":"b"*64}]*87
        v=evaluate(evs)
        self.assertEqual(v["verdict"],"FAIL"); self.assertIn("retry_storm", v["reasons"])
    def test_single_download_then_ok(self):
        v=evaluate([{"ensure_rc":1,"http_status":503},{"ensure_rc":0}])
        self.assertEqual(v["verdict"],"PASS")
    def test_alerts_deduped_in_eval(self):
        evs=[{"ensure_rc":1,"expected_sha":"a"*64,"actual_sha":"b"*64,"ts":i*10} for i in range(5)]
        v=evaluate(evs)
        self.assertEqual(v["alerts"],1); self.assertEqual(v["suppressed"],4)

if __name__=="__main__": unittest.main()
