import json, subprocess, sys, tempfile, unittest, os
sys.path.insert(0, os.path.dirname(__file__))
from cucloud_accept_guard import evaluate

GOOD = {
 "window_start": "2026-12-25T11:00:00+08:00", "deployed_at": "2026-12-25T10:00:00+08:00",
 "wine_prefixes": {p: {"exists": True, "nonempty": True} for p in
   ["wineprefix64","prefix-wow64","prefix-qemu10","prefix-qemu32"]},
 "cleanup_drill": {"attempts": 4, "refused": 4, "deleted": 0},
 "credentials": {"source": "vault", "plaintext_fields": 0, "vault_ref": "cred://cucloud"},
}

class T(unittest.TestCase):
    def test_good(self): self.assertEqual(evaluate(GOOD), [])
    def test_empty_red(self): self.assertTrue(evaluate({}))
    def test_missing_prefix(self):
        e = json.loads(json.dumps(GOOD)); del e["wine_prefixes"]["prefix-qemu32"]
        self.assertTrue(any("prefix-qemu32" in x for x in evaluate(e)))
    def test_empty_prefix(self):
        e = json.loads(json.dumps(GOOD)); e["wine_prefixes"]["wineprefix64"]["nonempty"]=False
        self.assertTrue(evaluate(e))
    def test_cleanup_deleted(self):
        e = json.loads(json.dumps(GOOD)); e["cleanup_drill"]["deleted"]=1
        self.assertTrue(evaluate(e))
    def test_cleanup_not_refused(self):
        e = json.loads(json.dumps(GOOD)); e["cleanup_drill"]["refused"]=3
        self.assertTrue(evaluate(e))
    def test_plaintext(self):
        e = json.loads(json.dumps(GOOD)); e["credentials"]["plaintext_fields"]=1
        self.assertTrue(evaluate(e))
    def test_not_vault(self):
        e = json.loads(json.dumps(GOOD)); e["credentials"]["source"]="config"
        self.assertTrue(evaluate(e))
    def test_window_before_deploy(self):
        e = json.loads(json.dumps(GOOD)); e["window_start"]="2026-12-25T09:00:00+08:00"
        self.assertTrue(evaluate(e))
    def test_cli_rc(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(GOOD, f); p=f.name
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__),"cucloud_accept_guard.py"), p])
        self.assertEqual(r.returncode, 0)
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            f.write("{bad"); p=f.name
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__),"cucloud_accept_guard.py"), p])
        self.assertEqual(r.returncode, 2)

if __name__ == "__main__": unittest.main()
