import json, subprocess, sys, tempfile, os, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wsync_accept_guard import evaluate

GOOD = {
  "deployed_at": "2026-12-25T08:00:00+08:00",
  "window": {"start": "2026-12-25T08:00:00+08:00", "end": "2026-12-25T09:05:00+08:00"},
  "workspace_sync_failed_1h": 1,
  "no_data": {"observable": True, "repos": ["newapi"], "stale_error_cleared": True},
  "backoff": {"next_check_s": 1800, "suppressed_logs": 42, "repo_isolated": True},
  "recovery": {"recovered": True, "error_cleared": True, "backoff_reset": True},
  "other_repos_ok": True,
}
def variant(**kw):
    import copy; d = copy.deepcopy(GOOD); d.update(kw); return d

class T(unittest.TestCase):
    def test_good_passes(self):
        ok, fails = evaluate(GOOD); self.assertTrue(ok, fails); self.assertEqual(fails, [])
    def test_failed_over_2_red(self):
        ok, fails = evaluate(variant(workspace_sync_failed_1h=111)); self.assertFalse(ok)
        self.assertTrue(any("workspace_sync_failed" in f for f in fails))
    def test_short_window_red(self):
        ok, _ = evaluate(variant(window={"start":"2026-12-25T08:00:00+08:00","end":"2026-12-25T08:30:00+08:00"}))
        self.assertFalse(ok)
    def test_window_before_deploy_red(self):
        ok, _ = evaluate(variant(window={"start":"2026-12-25T07:00:00+08:00","end":"2026-12-25T08:05:00+08:00"}))
        self.assertFalse(ok)
    def test_no_data_not_observable_red(self):
        ok, _ = evaluate(variant(no_data={"observable":False,"repos":[],"stale_error_cleared":False}))
        self.assertFalse(ok)
    def test_backoff_not_effective_red(self):
        ok, _ = evaluate(variant(backoff={"next_check_s":60,"suppressed_logs":0,"repo_isolated":False}))
        self.assertFalse(ok)
    def test_recovery_not_cleared_red(self):
        ok, _ = evaluate(variant(recovery={"recovered":True,"error_cleared":False,"backoff_reset":False}))
        self.assertFalse(ok)
    def test_missing_evidence_red(self):
        for k in list(GOOD):
            d = variant(); del d[k]; ok, fails = evaluate(d)
            self.assertFalse(ok, k); self.assertTrue(fails, k)
    def test_cli_rc(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "ev.json")
            json.dump(GOOD, open(p, "w"))
            r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "wsync_accept_guard.py"), p], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            json.dump(variant(workspace_sync_failed_1h=99), open(p, "w"))
            r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "wsync_accept_guard.py"), p], capture_output=True, text=True)
            self.assertEqual(r.returncode, 1)
            open(p, "w").write("{bad")
            r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "wsync_accept_guard.py"), p], capture_output=True, text=True)
            self.assertEqual(r.returncode, 2)
if __name__ == "__main__": unittest.main()
