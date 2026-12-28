import sys, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/"harness"))
from gitcred_caller import GitcredCaller
class T(unittest.TestCase):
    def make(self,statuses):
        calls=[];evicted=[]
        def transport(lease):
            calls.append(lease);return statuses.pop(0)
        c=GitcredCaller(transport,threshold=2,cooldown_s=600,on_evict=evicted.append)
        return c,calls,evicted
    def test_circuit_opens_evicts_and_suppresses_without_transport(self):
        c,calls,evicted=self.make([404,404,200])
        self.assertEqual(c.fetch("L1",0)["action"],"retry")
        r=c.fetch("L1",1);self.assertEqual(r["action"],"circuit_open");self.assertEqual(evicted,["L1"])
        r=c.fetch("L1",100);self.assertEqual(r["action"],"suppressed");self.assertEqual(len(calls),2)  # no transport in cooldown
    def test_new_lease_passes_and_success_resets(self):
        c,calls,evicted=self.make([404,200,404,200])
        c.fetch("L1",0);self.assertEqual(c.fetch("L1",1)["action"],"ok")
        self.assertEqual(c.fetch("L2",2)["action"],"retry");self.assertEqual(c.fetch("L2",3)["action"],"ok")
        self.assertEqual(evicted,[])
    def test_config_threshold_cooldown(self):
        c,calls,evicted=self.make([404,404,404])
        c2=GitcredCaller(lambda l:404,threshold=3,cooldown_s=60,on_evict=evicted.append)
        for t in (0,1):self.assertEqual(c2.fetch("L9",t)["action"],"retry")
        r=c2.fetch("L9",2);self.assertEqual(r["cooldown_until"],62)
    def test_transport_exception_is_error_no_reset(self):
        seq=[404,None,404]
        def tr(l):
            s=seq.pop(0)
            if s is None:raise ConnectionError("boom")
            return s
        c=GitcredCaller(tr,threshold=2,cooldown_s=600)
        c.fetch("L1",0);self.assertEqual(c.fetch("L1",1)["action"],"error")
        self.assertEqual(c.fetch("L1",2)["action"],"circuit_open")
if __name__=="__main__":unittest.main()
