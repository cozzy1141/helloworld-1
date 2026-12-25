import json, subprocess, sys, tempfile, os, unittest
sys.path.insert(0, os.path.dirname(__file__))
from sockpath_accept_guard import evaluate

GOOD = {
 "deployed_at": "2026-12-25T10:00:00+08:00",
 "window_start": "2026-12-25T10:05:00+08:00",
 "long_tmpdir": {"desired_len": 140, "guarded_path": "/tmp/br-0123456789abcdef.sock",
   "guarded_len": 28, "bind_ok": True, "connect_ok": True, "mapping_log_count": 1,
   "repeat_calls": 5, "repeat_mapping_log_count": 1},
 "stale_unlink": {"stale_existed": True, "unlinked_before_bind": True, "bind_ok": True,
   "live_socket_preserved": True},
 "short_path": {"desired": "/tmp/br.sock", "guarded": "/tmp/br.sock", "bind_ok": True,
   "mapping_log_count": 0},
 "boundary": {"len_107_unchanged": True, "len_108_mapped": True},
}

class T(unittest.TestCase):
    def test_good(self): self.assertEqual(evaluate(GOOD), [])
    def test_empty(self): self.assertTrue(evaluate({}))
    def test_window_before_deploy(self):
        e = json.loads(json.dumps(GOOD)); e["window_start"]="2026-12-25T09:00:00+08:00"
        self.assertTrue(any("window" in x for x in evaluate(e)))
    def test_long_bind_fail(self):
        e = json.loads(json.dumps(GOOD)); e["long_tmpdir"]["bind_ok"]=False
        self.assertTrue(evaluate(e))
    def test_guarded_too_long(self):
        e = json.loads(json.dumps(GOOD)); e["long_tmpdir"]["guarded_len"]=120
        self.assertTrue(evaluate(e))
    def test_mapping_log_spam(self):
        e = json.loads(json.dumps(GOOD)); e["long_tmpdir"]["repeat_mapping_log_count"]=5
        self.assertTrue(evaluate(e))
    def test_mapping_log_missing(self):
        e = json.loads(json.dumps(GOOD)); e["long_tmpdir"]["mapping_log_count"]=0
        self.assertTrue(evaluate(e))
    def test_stale_not_unlinked(self):
        e = json.loads(json.dumps(GOOD)); e["stale_unlink"]["unlinked_before_bind"]=False
        self.assertTrue(evaluate(e))
    def test_live_socket_killed(self):
        e = json.loads(json.dumps(GOOD)); e["stale_unlink"]["live_socket_preserved"]=False
        self.assertTrue(evaluate(e))
    def test_short_changed(self):
        e = json.loads(json.dumps(GOOD)); e["short_path"]["guarded"]="/tmp/br-0123456789abcdef.sock"
        self.assertTrue(evaluate(e))
    def test_boundary(self):
        e = json.loads(json.dumps(GOOD)); e["boundary"]["len_108_mapped"]=False
        self.assertTrue(evaluate(e))
    def test_cli_rc(self):
        g = os.path.join(os.path.dirname(__file__), "sockpath_accept_guard.py")
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(GOOD, f); p = f.name
        self.assertEqual(subprocess.run([sys.executable, g, p]).returncode, 0)
        with open(p, "w") as f: f.write("{}")
        self.assertEqual(subprocess.run([sys.executable, g, p]).returncode, 1)
        with open(p, "w") as f: f.write("not json")
        self.assertEqual(subprocess.run([sys.executable, g, p]).returncode, 2)

if __name__ == "__main__": unittest.main()
