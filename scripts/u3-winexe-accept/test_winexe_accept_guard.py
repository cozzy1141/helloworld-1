import json, subprocess, sys, tempfile, os, unittest
sys.path.insert(0, os.path.dirname(__file__))
from winexe_accept_guard import evaluate

GOOD = {
  "deregistered": {"count": 3, "span_minutes": 12, "reset_by_ok": False, "trigger": "deregistered"},
  "cleanup_log": ["stop_reconnect","remove_autostart","remove_credentials","purge_optin","delayed_self_delete","completion_marker"],
  "completion_marker": {"present": True, "ts": "2026-12-25T07:00:00+08:00"},
  "residual_scan": {"files": 0, "autostart": 0, "credentials": 0, "processes": 0},
  "reinstall": {"recovered": True, "registered": True},
}
def clone(): return json.loads(json.dumps(GOOD))
class T(unittest.TestCase):
  def test_good_pass(self): self.assertEqual(evaluate(clone()), [])
  def test_missing_red(self): self.assertTrue(evaluate({}))
  def test_dereg_insufficient(self):
    e=clone(); e["deregistered"]["count"]=2; self.assertTrue(evaluate(e))
    e=clone(); e["deregistered"]["span_minutes"]=5; self.assertTrue(evaluate(e))
    e=clone(); e["deregistered"]["trigger"]="network"; self.assertTrue(evaluate(e))
  def test_cleanup_order(self):
    e=clone(); e["cleanup_log"]=list(reversed(e["cleanup_log"])); self.assertTrue(evaluate(e))
    e=clone(); e["cleanup_log"]=e["cleanup_log"][:-1]; self.assertTrue(evaluate(e))
  def test_marker_and_residual(self):
    e=clone(); e["completion_marker"]["present"]=False; self.assertTrue(evaluate(e))
    e=clone(); e["residual_scan"]["files"]=1; self.assertTrue(evaluate(e))
  def test_reinstall(self):
    e=clone(); e["reinstall"]["recovered"]=False; self.assertTrue(evaluate(e))
  def test_cli_rc(self):
    with tempfile.NamedTemporaryFile("w",suffix=".json",delete=False) as f:
      json.dump(GOOD,f); p=f.name
    r=subprocess.run([sys.executable,os.path.join(os.path.dirname(__file__),"winexe_accept_guard.py"),p],capture_output=True,text=True)
    self.assertEqual(r.returncode,0,r.stdout+r.stderr)
    with tempfile.NamedTemporaryFile("w",suffix=".json",delete=False) as f:
      json.dump({},f); p2=f.name
    r=subprocess.run([sys.executable,os.path.join(os.path.dirname(__file__),"winexe_accept_guard.py"),p2],capture_output=True,text=True)
    self.assertEqual(r.returncode,1)
if __name__=="__main__": unittest.main()
