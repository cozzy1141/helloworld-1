import os,sys,tempfile,unittest
sys.path.insert(0,os.path.dirname(__file__))
from account_node import NodeRegistry
from usage_ledger import UsageLedger,quota_used_percent,quota_blocked

def reg(nodes):
    r=NodeRegistry(tempfile.mktemp(suffix='.json'))
    r.sync(nodes,'h'); return r
def node(u,rem): return {"provider_id":"muse","account_uuid":u,"alias":u,"auth_state":"online","quota_percent":rem,"capabilities":["text"]}

class QuotaDirection(unittest.TestCase):
    # daemon quota_percent = remaining (rem_pct=100-used, protocol_muse.rs)
    def test_healthy_remaining95_eligible_depleted5_blocked(self):
        ids=[n for n,_ in reg([node('healthy',95),node('depleted',5)]).eligible()]
        self.assertIn('muse:healthy',ids); self.assertNotIn('muse:depleted',ids)
    def test_prefers_most_remaining(self):
        ids=[n for n,_ in reg([node('low',20),node('high',80)]).eligible()]
        self.assertEqual(ids[0],'muse:high')
    def test_boundary_used90(self):
        self.assertTrue(quota_blocked(10)); self.assertFalse(quota_blocked(11))
        self.assertEqual(quota_used_percent(95),5)
    def test_missing_not_zero(self):
        self.assertIsNone(quota_used_percent(None)); self.assertFalse(quota_blocked(None))
class Ledger(unittest.TestCase):
    def test_idempotent_and_missing_not_zero(self):
        L=UsageLedger(tempfile.mktemp(suffix='.db'))
        L.record_event('e1','muse','u1',tokens=None,ts=1000)
        L.record_event('e1','muse','u1',tokens=999,ts=1000)  # dup ignored
        s=L.summary('muse'); self.assertEqual(s['events'],1); self.assertIsNone(s['tokens_total']); self.assertEqual(s['events_missing'],1)
    def test_snapshot_stale_unknown(self):
        L=UsageLedger(tempfile.mktemp(suffix='.db'))
        L.record_snapshot('u1',remaining=95,ts=1000)
        self.assertEqual(L.latest_quota('u1',now=1100,ttl=900)['used_percent'],5)
        self.assertEqual(L.latest_quota('u1',now=9999,ttl=900)['state'],'UNKNOWN')
if __name__=='__main__': unittest.main()
