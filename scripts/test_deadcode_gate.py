#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
GATE=os.path.join(os.path.dirname(os.path.abspath(__file__)),"deadcode_gate.py")
def run(reg,obs,*extra):
    with tempfile.TemporaryDirectory() as d:
        rp,op=os.path.join(d,"r.json"),os.path.join(d,"o.json")
        json.dump(reg,open(rp,"w")); json.dump(obs,open(op,"w"))
        p=subprocess.run([sys.executable,GATE,"--registry",rp,"--observed",op,"--json","--today","2026-12-25",*extra],
                         capture_output=True,text=True)
        return p.returncode,json.loads(p.stdout)
E=lambda s,**k:{"symbol":s,"file":"a.go","owner":"bridge","reason":"legacy","expires":"2027-01-01",**k}
O=lambda s,r=0:{"symbol":s,"file":"a.go","refs":r}
class T(unittest.TestCase):
    def kinds(self,out): return sorted(v["kind"] for v in out["violations"])
    def test_pass_baseline_matches(self):
        rc,out=run({"entries":[E("Foo")]},{"reports":[O("Foo"),O("Bar",3)]},"--enforce")
        self.assertEqual((rc,out["verdict"]),(0,"PASS"))
    def test_new_deadcode(self):
        rc,out=run({"entries":[]},{"reports":[O("NewDead")]},"--enforce")
        self.assertEqual(rc,1); self.assertEqual(self.kinds(out),["new_deadcode"])
    def test_shadow_rc0(self):
        rc,out=run({"entries":[]},{"reports":[O("NewDead")]})
        self.assertEqual((rc,out["verdict"],out["mode"]),(0,"FAIL","shadow"))
    def test_ghost_and_revived(self):
        rc,out=run({"entries":[E("Gone"),E("Back")]},{"reports":[O("Back",2)]},"--enforce")
        self.assertEqual(self.kinds(out),["ghost_baseline","revived"])
    def test_expired_allowlist(self):
        rc,out=run({"entries":[E("Foo",expires="2026-01-01")]},{"reports":[O("Foo")]},"--enforce")
        self.assertEqual(self.kinds(out),["expired_allowlist"])
    def test_unknown_refs_not_pass(self):
        rc,out=run({"entries":[]},{"reports":[{"symbol":"X","file":"a.go","refs":None}]},"--enforce")
        self.assertEqual(rc,1); self.assertEqual(self.kinds(out),["unknown_refs"])
    def test_duplicate_and_missing(self):
        rc,out=run({"entries":[E("Foo"),E("Foo"),{"symbol":"NoOwner"}]},{"reports":[O("Foo")]},"--enforce")
        self.assertEqual(self.kinds(out),["duplicate","missing_fields"])
    def test_bad_input_rc2(self):
        rc,out=run({"entries":{}},{"reports":[]})
        self.assertEqual((rc,out["verdict"]),(2,"UNKNOWN"))
if __name__=="__main__": unittest.main()
