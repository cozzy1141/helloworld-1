import unittest
from workspace_sync_guard import SyncGuard, classify

class T(unittest.TestCase):
    def test_classify_source_missing(self):
        self.assertEqual(classify(RuntimeError("workspace source missing: newapi/x under /home/collin")),"source_missing")
        self.assertEqual(classify(RuntimeError("repo_empty: missing .git")),"source_missing")
        self.assertEqual(classify(ConnectionError("fetch timeout")),"transient")
    def test_no_data_clears_stale_error(self):
        g=SyncGuard()
        g.record_failure("newapi",ConnectionError("fetch timeout"),now=0)
        self.assertIsNotNone(g.status("newapi")["error"])
        g.record_failure("newapi",RuntimeError("workspace source missing: newapi under /home/collin"),now=10)
        s=g.status("newapi")
        self.assertEqual(s["state"],"no_data"); self.assertIsNone(s["error"])
        self.assertEqual(s["reason"],"source_missing"); self.assertGreaterEqual(s["next_check_s"],1800)
    def test_backoff_suppression_and_isolation(self):
        g=SyncGuard(); e=RuntimeError("workspace source missing: newapi under /home/collin")
        logs=[g.record_failure("newapi",e,now=t) for t in (0,60,120)]
        self.assertTrue(logs[0]); self.assertEqual(logs[1:], [None,None])
        self.assertEqual(g.status("newapi")["suppressed"],2)
        self.assertTrue(g.record_failure("bridge",ConnectionError("timeout"),now=130))
        self.assertEqual(g.status("bridge")["state"],"error")
    def test_recovery_clears(self):
        g=SyncGuard(); e=RuntimeError("workspace source missing: newapi under /home/collin")
        g.record_failure("newapi",e,now=0); g.record_success("newapi",now=2000)
        s=g.status("newapi"); self.assertEqual(s["state"],"ok")
        self.assertEqual(s["suppressed"],0); self.assertEqual(s["next_check_s"],0)
    def test_persist_roundtrip(self):
        g=SyncGuard(); e=RuntimeError("workspace source missing: newapi under /home/collin")
        g.record_failure("newapi",e,now=100)
        g2=SyncGuard.from_dict(g.to_dict())
        self.assertEqual(g2.status("newapi")["state"],"no_data")
        self.assertGreaterEqual(g2.status("newapi")["next_check_s"],1800)
if __name__=="__main__": unittest.main()
