import unittest, sys, os
sys.path.insert(0, os.path.dirname(__file__))
from instabox_close_guard import evaluate, binary_table, plan_line

CRIT = {"shadow_deployed":"PASS","provider_merged":"UNKNOWN","cred_probe":"UNKNOWN",
        "session_registered":"UNKNOWN","session_clone_push":"UNKNOWN","decision_log":"UNKNOWN"}
ACTIONS = {"shadow_applied_false":True,"candidate_removed":True,
           "canary_suspended_data_retained":True,"canary_deleted":False,
           "key_revocation":["canary bridge-canary","orphan first-code check"],
           "plan_line":"InstaBox FAIL关闭 2026-12-25 18:00 shadow停用"}
def ev(**kw):
    d={"verdict":"FAIL关闭","past_deadline":True,"criteria":dict(CRIT),"actions":dict(ACTIONS)}
    d.update(kw); return d

class T(unittest.TestCase):
    def test_final_fail_all_actions_ok(self):
        rc,miss=evaluate(ev()); self.assertEqual(rc,0); self.assertEqual(miss,[])
    def test_pass_refuses_close(self):
        rc,miss=evaluate(ev(verdict="PASS切流")); self.assertEqual(rc,1)
        self.assertTrue(any("pass" in m for m in miss))
    def test_nonfinal_fail_refuses(self):
        rc,_=evaluate(ev(past_deadline=False)); self.assertEqual(rc,1)
    def test_missing_action_red(self):
        a=dict(ACTIONS); a["candidate_removed"]=False
        rc,miss=evaluate(ev(actions=a)); self.assertEqual(rc,1)
        self.assertIn("candidate_removed",miss)
    def test_canary_delete_without_retain_red(self):
        a=dict(ACTIONS); a["canary_deleted"]=True; a["canary_suspended_data_retained"]=False
        rc,_=evaluate(ev(actions=a)); self.assertEqual(rc,1)
    def test_empty_revocation_red(self):
        a=dict(ACTIONS); a["key_revocation"]=[]
        rc,miss=evaluate(ev(actions=a)); self.assertEqual(rc,1)
        self.assertIn("key_revocation",miss)
    def test_plaintext_key_rc2(self):
        rc,_=evaluate(ev(api_key="x")); self.assertEqual(rc,2)
    def test_binary_table_six_rows(self):
        t=binary_table(CRIT); self.assertEqual(len(t),6)
        self.assertIn("shadow_deployed",t[0]); self.assertIn("PASS",t[0])
    def test_plan_line_contains_fail(self):
        self.assertIn("FAIL关闭",plan_line(CRIT))
    def test_garbage_rc2(self):
        self.assertEqual(evaluate(None)[0],2)
        self.assertEqual(evaluate({"verdict":"?"})[0],2)
if __name__=="__main__": unittest.main()
