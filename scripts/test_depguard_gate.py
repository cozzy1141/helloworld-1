#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE=os.path.dirname(os.path.abspath(__file__)); GATE=os.path.join(HERE,"depguard_gate.py")
def run(reg,obs,*extra):
    with tempfile.TemporaryDirectory() as d:
        rp=os.path.join(d,"reg.json"); op=os.path.join(d,"obs.json")
        if reg is not None: json.dump(reg,open(rp,"w"))
        if obs is not None: json.dump(obs,open(op,"w"))
        p=subprocess.run([sys.executable,GATE,"--registry",rp,"--observed",op,"--json","--today","2026-12-25",*extra],capture_output=True,text=True)
        try: out=json.loads(p.stdout)
        except Exception: out={"raw":p.stdout,"err":p.stderr}
        return p.returncode,out
REG={"rules":[
 {"from":"internal/api","allow":["internal/store","internal/model"],"deny":["internal/exec"],"owner":"arch","reason":"api not exec"},
 {"from":"internal/store","allow":["internal/model"],"deny":[],"owner":"arch","reason":"store leaf-ish"}],
 "exceptions":[]}
OK={"imports":[{"from":"internal/api/handler","to":"internal/store/db"},{"from":"internal/store/db","to":"internal/model/user"}]}
class T(unittest.TestCase):
    def kinds(self,out): return sorted(v["kind"] for v in out.get("violations",[]))
    def test_ok_pass(self):
        rc,out=run(REG,OK,"--enforce"); self.assertEqual(rc,0); self.assertEqual(out["verdict"],"PASS")
    def test_denied_dep(self):
        obs={"imports":[{"from":"internal/api/handler","to":"internal/exec/runner"}]}
        rc,out=run(REG,obs,"--enforce"); self.assertEqual(rc,1); self.assertIn("denied_dep",self.kinds(out))
    def test_unallowed_dep(self):
        obs={"imports":[{"from":"internal/store/db","to":"internal/api/handler"}]}
        rc,out=run(REG,obs,"--enforce"); self.assertEqual(rc,1); self.assertIn("unallowed_dep",self.kinds(out))
    def test_shadow_rc0_but_fail(self):
        obs={"imports":[{"from":"internal/api/handler","to":"internal/exec/runner"}]}
        rc,out=run(REG,obs); self.assertEqual(rc,0); self.assertEqual(out["verdict"],"FAIL")
    def test_unknown_from_not_pass(self):
        obs={"imports":[{"from":"internal/newpkg/x","to":"internal/model/user"}]}
        rc,out=run(REG,obs,"--enforce"); self.assertEqual(rc,1); self.assertIn("unknown_from",self.kinds(out))
    def test_exception_allows_and_expired(self):
        reg=dict(REG); reg["exceptions"]=[{"from":"internal/api/handler","to":"internal/exec/runner","owner":"arch","reason":"temp","expires":"2027-01-01"}]
        obs={"imports":[{"from":"internal/api/handler","to":"internal/exec/runner"}]}
        rc,out=run(reg,obs,"--enforce"); self.assertEqual(out["verdict"],"PASS")
        reg["exceptions"][0]["expires"]="2026-01-01"
        rc,out=run(reg,obs,"--enforce"); self.assertEqual(rc,1); self.assertIn("expired_exception",self.kinds(out))
    def test_ghost_exception_and_duplicate_rule(self):
        reg=json.loads(json.dumps(REG)); reg["rules"].append(dict(REG["rules"][0]))
        reg["exceptions"]=[{"from":"internal/api/a","to":"internal/exec/b","owner":"a","reason":"r","expires":"2027-01-01"}]
        rc,out=run(reg,OK,"--enforce"); self.assertEqual(rc,1)
        self.assertIn("duplicate_rule",self.kinds(out)); self.assertIn("ghost_exception",self.kinds(out))
    def test_missing_input_unknown_rc2(self):
        rc,out=run(None,OK,"--enforce"); self.assertEqual(rc,2); self.assertEqual(out["verdict"],"UNKNOWN")
    def test_missing_fields(self):
        reg={"rules":[{"from":"internal/api"}],"exceptions":[]}
        rc,out=run(reg,OK,"--enforce"); self.assertEqual(rc,1); self.assertIn("missing_fields",self.kinds(out))
if __name__=="__main__": unittest.main()
