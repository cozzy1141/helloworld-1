import os,sys,unittest
sys.path.insert(0,os.path.dirname(__file__))
from router_ctx import project,digest,recall
class RouterCtx(unittest.TestCase):
    def test_closed_set(self):
        p=project({"user_words":["a"],"junk":[1]})
        self.assertNotIn("junk",p); self.assertEqual(p["user_words"],["a"])
    def test_deterministic(self):
        s={"open_rows":[{"id":"x"}],"user_words":["u"]}
        self.assertEqual(digest(s),digest(dict(s)))
    def test_recall_unknown_not_fabricated(self):
        self.assertEqual(recall({},"nope")["state"],"UNKNOWN")
    def test_recall_sha_mismatch_blocked(self):
        idx={"r":{"sha256":"a"*64}}
        self.assertEqual(recall(idx,"r","b"*64)["state"],"blocked")
        self.assertEqual(recall(idx,"r","a"*64)["state"],"OK")
if __name__=="__main__": unittest.main()
