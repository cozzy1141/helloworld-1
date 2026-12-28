import sys, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/"harness"))
from gitcred_circuit import LeaseCircuit
class T(unittest.TestCase):
    def test_threshold_opens_and_evicts(self):
        c=LeaseCircuit(threshold=3,cooldown_s=600)
        self.assertEqual(c.record("L1",404,0)["action"],"retry")
        self.assertEqual(c.record("L1",404,10)["action"],"retry")
        r=c.record("L1",404,20); self.assertEqual(r["action"],"circuit_open"); self.assertTrue(r["evicted"])
    def test_cooldown_no_retry_growth(self):
        c=LeaseCircuit(threshold=2,cooldown_s=600)
        c.record("L1",404,0); c.record("L1",404,1)
        before=c.retry_count["L1"]
        for t in (2,100,599):
            self.assertEqual(c.record("L1",404,t)["action"],"suppressed")
            self.assertFalse(c.should_retry("L1",t))
        self.assertEqual(c.retry_count["L1"],before)  # growth 0 in cooldown
    def test_success_resets_and_new_lease_ok(self):
        c=LeaseCircuit(threshold=3)
        c.record("L1",404,0); c.record("L1",200,1)
        self.assertEqual(c.record("L1",404,2)["consecutive_404"],1)
        self.assertEqual(c.record("L2",200,2)["action"],"ok")
    def test_other_lease_unaffected(self):
        c=LeaseCircuit(threshold=1)
        c.record("L1",404,0)
        self.assertTrue(c.should_retry("L2",1))
    def test_non404_error_no_reset(self):
        c=LeaseCircuit(threshold=3)
        c.record("L1",404,0);c.record("L1",404,1)
        self.assertEqual(c.record("L1",500,2)["action"],"error")
        self.assertEqual(c.record("L1",404,3)["action"],"circuit_open")
if __name__=="__main__": unittest.main()
