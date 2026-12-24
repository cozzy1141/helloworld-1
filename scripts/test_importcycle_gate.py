import json, os, subprocess, sys, tempfile, unittest
HERE=os.path.dirname(os.path.abspath(__file__)); SCRIPT=os.path.join(HERE,"importcycle_gate.py")
def run(args): return subprocess.run([sys.executable,SCRIPT]+args,capture_output=True,text=True)
def pkg(root,path,name,imports=()):
    d=os.path.join(root,path); os.makedirs(d,exist_ok=True)
    imps="\n".join(f'\t_ "{i}"' for i in imports)
    open(os.path.join(d,"x.go"),"w").write(f"package {name}\nimport (\n{imps}\n)\n")
class T(unittest.TestCase):
    def setUp(self): self.t=tempfile.mkdtemp()
    def test_acyclic_green(self):
        pkg(self.t,"a","a",["example.com/m/b"]); pkg(self.t,"b","b")
        r=run(["--root",self.t,"--module","example.com/m","--json"]); self.assertEqual(r.returncode,0,r.stdout+r.stderr)
        self.assertEqual(json.loads(r.stdout)["cycles"],[])
    def test_cycle_shadow_rc0_reported(self):
        pkg(self.t,"a","a",["example.com/m/b"]); pkg(self.t,"b","b",["example.com/m/a"])
        r=run(["--root",self.t,"--module","example.com/m","--json"]); self.assertEqual(r.returncode,0)
        self.assertEqual(len(json.loads(r.stdout)["cycles"]),1)
    def test_cycle_enforce_rc1(self):
        pkg(self.t,"a","a",["example.com/m/b"]); pkg(self.t,"b","b",["example.com/m/a"])
        self.assertEqual(run(["--root",self.t,"--module","example.com/m","--enforce"]).returncode,1)
    def test_missing_root_rc2_unknown(self):
        r=run(["--root",os.path.join(self.t,"nope"),"--module","example.com/m","--json"])
        self.assertEqual(r.returncode,2); self.assertIn("UNKNOWN",r.stdout)
    def test_empty_root_rc2_no_fake_green(self):
        self.assertEqual(run(["--root",self.t,"--module","example.com/m"]).returncode,2)
    def test_forbid_edge_enforce(self):
        pkg(self.t,"cmd","cmd",["example.com/m/internal/db"]); pkg(self.t,"internal/db","db")
        r=run(["--root",self.t,"--module","example.com/m","--enforce","--forbid","cmd>internal/db","--json"])
        self.assertEqual(r.returncode,1); self.assertEqual(len(json.loads(r.stdout)["forbidden"]),1)
    def test_external_and_test_imports_ignored(self):
        pkg(self.t,"a","a",["fmt","github.com/x/y"])
        open(os.path.join(self.t,"a","x_test.go"),"w").write('package a\nimport _ "example.com/m/a"\n')
        r=run(["--root",self.t,"--module","example.com/m","--enforce","--json"])
        self.assertEqual(r.returncode,0,r.stdout); self.assertEqual(json.loads(r.stdout)["cycles"],[])
    def test_hidden_vendor_excluded(self):
        pkg(self.t,"a","a"); pkg(self.t,"vendor/v","v",["example.com/m/vendor/v"])
        pkg(self.t,".gopath/g","g",["example.com/m/.gopath/g"])
        self.assertEqual(run(["--root",self.t,"--module","example.com/m","--enforce"]).returncode,0)
if __name__=="__main__": unittest.main()
