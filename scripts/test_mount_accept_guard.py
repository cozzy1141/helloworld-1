import json, subprocess, sys, unittest, os, tempfile
sys.path.insert(0, os.path.dirname(__file__))
from mount_accept_guard import evaluate

GOOD = {
 "deployed_at": 1000, "window_start": 1100,
 "validate_rejects": {"dotdot": True, "symlink_escape": True, "relative": True, "system_target": True, "recursive": True},
 "idempotent_noop": {"second_decide": "Noop", "mount_syscalls": 1},
 "conflict": {"decide": "Conflict", "raised": True, "stacked_mounts": 0},
 "rw": {"write_ok": True, "readback_match": True, "ro_write_blocked": True},
 "unmount": {"residual_mounts": 0, "residual_files": 0},
}
def clone(): return json.loads(json.dumps(GOOD))

class T(unittest.TestCase):
 def test_good(self): self.assertEqual(evaluate(clone()), [])
 def test_empty(self): self.assertTrue(evaluate({}))
 def test_window_before_deploy(self):
  e=clone(); e["window_start"]=900; self.assertTrue(evaluate(e))
 def test_validate_miss(self):
  e=clone(); e["validate_rejects"]["symlink_escape"]=False; self.assertTrue(evaluate(e))
 def test_noop_not_idempotent(self):
  e=clone(); e["idempotent_noop"]["mount_syscalls"]=2; self.assertTrue(evaluate(e))
 def test_conflict_stacked(self):
  e=clone(); e["conflict"]["stacked_mounts"]=1; self.assertTrue(evaluate(e))
 def test_conflict_not_raised(self):
  e=clone(); e["conflict"]["raised"]=False; self.assertTrue(evaluate(e))
 def test_rw_mismatch(self):
  e=clone(); e["rw"]["readback_match"]=False; self.assertTrue(evaluate(e))
 def test_ro_not_blocked(self):
  e=clone(); e["rw"]["ro_write_blocked"]=False; self.assertTrue(evaluate(e))
 def test_residual(self):
  e=clone(); e["unmount"]["residual_mounts"]=1; self.assertTrue(evaluate(e))
 def test_cli_bad_input(self):
  with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
   f.write("{bad"); p=f.name
  r=subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__),"mount_accept_guard.py"), p], capture_output=True)
  self.assertEqual(r.returncode, 2)
 def test_cli_good(self):
  with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
   json.dump(GOOD,f); p=f.name
  r=subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__),"mount_accept_guard.py"), p], capture_output=True)
  self.assertEqual(r.returncode, 0)

if __name__ == "__main__": unittest.main()
