#!/usr/bin/env python3
import json, os, subprocess, sys, tempfile, unittest
HERE=os.path.dirname(os.path.abspath(__file__))
GATE=os.path.join(HERE,"error_classification_gate.py")
def run(root,reg,*extra):
    return subprocess.run([sys.executable,GATE,"--root",root,"--registry",reg,*extra],capture_output=True,text=True)
class T(unittest.TestCase):
    def setUp(self):
        self.d=tempfile.mkdtemp()
        os.makedirs(os.path.join(self.d,"pkg"))
        with open(os.path.join(self.d,"pkg","a.go"),"w") as f:
            f.write('package pkg\nimport "strings"\nfunc F(err error) bool { return strings.Contains(err.Error(), "rate limit") }\n')
        self.reg=os.path.join(self.d,"reg.json")
    def write_reg(self,obj):
        with open(self.reg,"w") as f: json.dump(obj,f)
    def good(self):
        return {"entries":[{"pattern":"rate limit","code":"RATE_LIMIT","class":"rate_limit","retryable":True,"owner":"bridge"}],"allowed_files":[]}
    def test_registered_green(self):
        self.write_reg(self.good()); r=run(self.d,self.reg,"--enforce")
        self.assertEqual(r.returncode,0,r.stdout+r.stderr); self.assertIn("GREEN",r.stdout)
    def test_unregistered_shadow_rc0_red(self):
        self.write_reg({"entries":[],"allowed_files":[]}); r=run(self.d,self.reg)
        self.assertEqual(r.returncode,0); self.assertIn("RED",r.stdout); self.assertIn("unregistered_pattern",r.stdout)
    def test_unregistered_enforce_rc1(self):
        self.write_reg({"entries":[],"allowed_files":[]}); r=run(self.d,self.reg,"--enforce")
        self.assertEqual(r.returncode,1)
    def test_missing_fields(self):
        self.write_reg({"entries":[{"pattern":"rate limit"}],"allowed_files":[]}); r=run(self.d,self.reg,"--enforce")
        self.assertEqual(r.returncode,1); self.assertIn("missing_fields",r.stdout)
    def test_invalid_class_and_duplicate(self):
        e=self.good()["entries"][0]; e2=dict(e); e2["class"]="bogus"
        self.write_reg({"entries":[e,e2],"allowed_files":[]}); r=run(self.d,self.reg,"--enforce")
        self.assertEqual(r.returncode,1); self.assertIn("duplicate_pattern",r.stdout); self.assertIn("invalid_class",r.stdout)
    def test_ghost_entry(self):
        g=self.good(); g["entries"].append({"pattern":"no such","code":"X","class":"unknown","retryable":False,"owner":"b"})
        self.write_reg(g); r=run(self.d,self.reg,"--enforce")
        self.assertEqual(r.returncode,1); self.assertIn("ghost_entry",r.stdout)
    def test_allowed_file_exempt(self):
        self.write_reg({"entries":[],"allowed_files":["pkg/a.go"]}); r=run(self.d,self.reg,"--enforce")
        self.assertEqual(r.returncode,0,r.stdout)
    def test_missing_registry_rc2_unknown(self):
        r=run(self.d,os.path.join(self.d,"nope.json"),"--enforce")
        self.assertEqual(r.returncode,2); self.assertIn("UNKNOWN",r.stdout+r.stderr)
    def test_json_machine_readable(self):
        self.write_reg(self.good()); r=run(self.d,self.reg,"--json")
        obj=json.loads(r.stdout); self.assertEqual(obj["patterns"],1); self.assertEqual(obj["violations"],[])
if __name__=="__main__": unittest.main()
