import json,subprocess,sys,tempfile,unittest,pathlib
S=pathlib.Path(__file__).with_name("capguard_acceptance_gate.py")
def run(ev,extra=()):
 with tempfile.TemporaryDirectory() as d:
  p=pathlib.Path(d)/"ev.json";p.write_text(json.dumps(ev) if not isinstance(ev,str) else ev)
  r=subprocess.run([sys.executable,str(S),"--evidence",str(p),"--today","2026-12-25","--json",*extra],capture_output=True,text=True)
  return r.returncode,json.loads(r.stdout or "{}")
GOOD={"head":"1be0cdc","items":{
 "dev_conc_readback":{"value":0,"source":"probe","ref":"probe-1","date":"2026-12-25"},
 "enroll_max_concurrent":{"value":0,"persisted":True,"source":"db","ref":"db-1","date":"2026-12-25"},
 "capguard_train_gate":{"verdict":"PASS","head":"1be0cdc","source":"gate","ref":"gate-1","date":"2026-12-25"}}}
import copy
class T(unittest.TestCase):
 def test_good_enforce(self):
  rc,o=run(GOOD,["--enforce"]);self.assertEqual(rc,0);self.assertEqual(o["verdict"],"PASS")
 def test_devconc_nonzero(self):
  e=copy.deepcopy(GOOD);e["items"]["dev_conc_readback"]["value"]=2
  rc,o=run(e,["--enforce"]);self.assertEqual(rc,1);self.assertIn("dev_conc_not_zero",str(o))
 def test_enroll_not_persisted(self):
  e=copy.deepcopy(GOOD);e["items"]["enroll_max_concurrent"]["persisted"]=False
  rc,o=run(e,["--enforce"]);self.assertEqual(rc,1)
 def test_gate_head_mismatch(self):
  e=copy.deepcopy(GOOD);e["items"]["capguard_train_gate"]["head"]="abc"
  rc,o=run(e,["--enforce"]);self.assertEqual(rc,1)
 def test_missing_item_unknown_shadow(self):
  e=copy.deepcopy(GOOD);del e["items"]["dev_conc_readback"]
  rc,o=run(e);self.assertEqual(rc,0);self.assertEqual(o["verdict"],"UNKNOWN")
 def test_estimate_source_rejected(self):
  e=copy.deepcopy(GOOD);e["items"]["dev_conc_readback"]["source"]="estimate"
  rc,o=run(e,["--enforce"]);self.assertEqual(rc,1)
 def test_stale(self):
  e=copy.deepcopy(GOOD);e["items"]["dev_conc_readback"]["date"]="2026-12-01"
  rc,o=run(e,["--enforce"]);self.assertEqual(rc,1)
 def test_bad_file_rc2(self):
  rc,o=run("{bad");self.assertEqual(rc,2);self.assertEqual(o["verdict"],"UNKNOWN")
if __name__=="__main__":unittest.main()
