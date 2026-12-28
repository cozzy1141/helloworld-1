import json, os, sys, tempfile, time, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from account_node import (AccountNodePool, DiehaoMCPClient, NodeRegistry,
                          classify_failure, NoEligibleNode)

ACCOUNTS = [
    {"provider_id": "muse", "account_uuid": "u1", "alias": "a1",
     "auth_state": "online", "quota_percent": 30, "capabilities": ["text"]},
    {"provider_id": "muse", "account_uuid": "u2", "alias": "a2",
     "auth_state": "online", "quota_percent": 95, "capabilities": ["text"]},
    {"provider_id": "muse", "account_uuid": "u3", "alias": "a3",
     "auth_state": "needs_auth", "quota_percent": 0, "capabilities": ["text"]},
]

class FakeTransport:
    def __init__(self, fail=None):
        self.calls = []; self.fail = fail
    def __call__(self, method, params):
        self.calls.append((method, params))
        name = params["name"]; args = params.get("arguments", {})
        if name == "diehao_list_accounts":
            return {"accounts": ACCOUNTS}
        if name == "diehao_ask_account":
            if self.fail: raise RuntimeError(self.fail)
            return {"text": "ok:" + args["account_uuid"]}
        raise AssertionError(name)

def make_pool(tmp, fail=None):
    t = FakeTransport(fail)
    client = DiehaoMCPClient(transport=t)
    reg = NodeRegistry(os.path.join(tmp, "nodes.json"))
    return AccountNodePool(client, reg), reg, t

class TestAccountNode(unittest.TestCase):
    def setUp(self): self.tmp = tempfile.mkdtemp()

    def test_sync_registers_only_sanitized_fields(self):
        pool, reg, _ = make_pool(self.tmp)
        nodes = pool.sync(host="desktop-1")
        self.assertEqual(len(nodes), 3)
        raw = open(os.path.join(self.tmp, "nodes.json")).read()
        for bad in ("cookie", "token", "password"):
            self.assertNotIn(bad, raw.lower())

    def test_dispatch_claims_lowest_quota_eligible_and_names_uuid(self):
        pool, reg, t = make_pool(self.tmp); pool.sync(host="h")
        out = pool.dispatch("review this")
        self.assertEqual(out["text"], "ok:u1")  # u2 quota>=90, u3 needs_auth
        ask = [c for c in t.calls if c[0] == "tools/call" and
               c[1]["name"] == "diehao_ask_account"][0]
        self.assertEqual(ask[1]["arguments"]["account_uuid"], "u1")
        self.assertIsNone(reg.get("muse:u1")["claim"])  # released

    def test_claim_is_exclusive_cas(self):
        pool, reg, _ = make_pool(self.tmp); pool.sync(host="h")
        self.assertTrue(reg.claim("muse:u1", "owner-a", ttl=60))
        self.assertFalse(reg.claim("muse:u1", "owner-b", ttl=60))
        reg.release("muse:u1", "owner-a")
        self.assertTrue(reg.claim("muse:u1", "owner-b", ttl=60))

    def test_expired_claim_reclaimable(self):
        pool, reg, _ = make_pool(self.tmp); pool.sync(host="h")
        reg.claim("muse:u1", "owner-a", ttl=-1)
        self.assertTrue(reg.claim("muse:u1", "owner-b", ttl=60))

    def test_no_eligible_node_raises_not_fakes(self):
        pool, reg, _ = make_pool(self.tmp); pool.sync(host="h")
        reg.claim("muse:u1", "x", ttl=60)
        with self.assertRaises(NoEligibleNode):
            pool.dispatch("hi")

    def test_needs_auth_failure_takes_node_offline(self):
        pool, reg, _ = make_pool(self.tmp, fail="needs_auth: login expired")
        pool.sync(host="h")
        with self.assertRaises(RuntimeError): pool.dispatch("hi")
        n = reg.get("muse:u1")
        self.assertEqual(n["auth_state"], "needs_auth")
        self.assertIsNone(n["claim"])

    def test_quota_failure_cools_down(self):
        pool, reg, _ = make_pool(self.tmp, fail="quota exhausted 429")
        pool.sync(host="h")
        with self.assertRaises(RuntimeError): pool.dispatch("hi")
        self.assertGreater(reg.get("muse:u1")["cooldown_until"], time.time())

    def test_classify_failure(self):
        self.assertEqual(classify_failure("needs_auth"), "auth")
        self.assertEqual(classify_failure("429 quota"), "quota")
        self.assertEqual(classify_failure("connection timeout"), "network")
        self.assertEqual(classify_failure("weird"), "unknown")

    def test_canary_records_health_without_claim_leak(self):
        pool, reg, _ = make_pool(self.tmp); pool.sync(host="h")
        self.assertTrue(pool.canary("muse:u1"))
        n = reg.get("muse:u1")
        self.assertIsNotNone(n["last_canary_ok"]); self.assertIsNone(n["claim"])

if __name__ == "__main__":
    unittest.main()
