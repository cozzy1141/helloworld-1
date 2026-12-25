import json, subprocess, sys, unittest
sys.path.insert(0, "scripts")
from piacp_accept_guard import evaluate

GOOD = {
 "deployed_at": "2026-12-25T10:00:00+08:00",
 "window_start": "2026-12-25T10:05:00+08:00",
 "window_end": "2026-12-25T11:05:00+08:00",
 "bundle_sha256": "a"*64, "manifest_sha256": "a"*64,
 "override_present": False, "ensure_rc": 0, "ensure_attempts": 12,
 "spawn_ensure_failures": 0, "spawn_attempts": 20,
 "features": ["turnLength", "BRIDGE_LANE"],
}
def ev(**kw):
    d = dict(GOOD); d.update(kw); return evaluate(d)

class T(unittest.TestCase):
    def test_good(self): self.assertEqual(ev(), [])
    def test_empty_red(self): self.assertTrue(evaluate({}))
    def test_sha_mismatch(self): self.assertTrue(ev(bundle_sha256="b"*64))
    def test_sha_prefix_not_enough(self): self.assertTrue(ev(bundle_sha256="a"*8, manifest_sha256="a"*8))
    def test_override_present(self): self.assertTrue(ev(override_present=True))
    def test_ensure_rc(self): self.assertTrue(ev(ensure_rc=1))
    def test_spawn_failures(self): self.assertTrue(ev(spawn_ensure_failures=3))
    def test_no_spawn_attempts(self): self.assertTrue(ev(spawn_attempts=0))
    def test_missing_feature(self): self.assertTrue(ev(features=["turnLength"]))
    def test_window_before_deploy(self): self.assertTrue(ev(window_start="2026-12-25T09:00:00+08:00"))
    def test_window_too_short(self): self.assertTrue(ev(window_end="2026-12-25T10:20:00+08:00"))
    def test_bad_types(self): self.assertTrue(evaluate({"ensure_rc": "0"}))
    def test_cli_empty_rc1(self):
        p = subprocess.run([sys.executable, "scripts/piacp_accept_guard.py"], input="{}", capture_output=True, text=True)
        self.assertEqual(p.returncode, 1)
    def test_cli_bad_json_rc2(self):
        p = subprocess.run([sys.executable, "scripts/piacp_accept_guard.py"], input="nope", capture_output=True, text=True)
        self.assertEqual(p.returncode, 2)
    def test_cli_good_rc0(self):
        p = subprocess.run([sys.executable, "scripts/piacp_accept_guard.py"], input=json.dumps(GOOD), capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stdout+p.stderr)

if __name__ == "__main__": unittest.main()
