import copy, json, subprocess, sys, tempfile, os, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from winrelease_accept_guard import evaluate

GOOD = {
 "tag": "v0.2.0", "deployed_at": "2026-12-25T10:00:00+08:00",
 "window_start": "2026-12-25T10:05:00+08:00",
 "ci": {"conclusion": "success", "guard_rc": 0, "synced_public": True},
 "manifest": {"generated": True, "version": "v0.2.0", "files": [
   {"name": "bridge-executor.exe", "size": 100, "sha256": "a"*64},
   {"name": "install.ps1", "size": 50, "sha256": "b"*64}]},
 "artifacts": [
   {"name": "bridge-executor.exe", "size": 100, "sha256": "a"*64},
   {"name": "install.ps1", "size": 50, "sha256": "b"*64},
   {"name": "bridge-executor.exe.sha256", "size": 80, "sha256": "c"*64},
   {"name": "release-manifest.json", "size": 200, "sha256": "d"*64}],
 "ps1": {"release_base": "https://github.com/stickland1101/bridge-release/releases/download",
         "pinned_old_version": False},
 "secret": {"required": ["BRIDGE_RELEASE_TOKEN"], "present": ["BRIDGE_RELEASE_TOKEN"],
            "values_leaked": False},
 "smoke": {"anonymous_download_ok": True, "sha_match": True, "install_ok": True,
           "exe_runs": True, "version_reported": "v0.2.0"},
}
def mut(fn):
    e = copy.deepcopy(GOOD); fn(e); return e
class T(unittest.TestCase):
    def test_good(self): self.assertEqual(evaluate(GOOD), [])
    def test_empty_red(self): self.assertTrue(evaluate({}))
    def test_window_before_deploy(self):
        self.assertTrue(evaluate(mut(lambda e: e.update(window_start="2026-12-25T09:00:00+08:00"))))
    def test_manifest_version_mismatch(self):
        self.assertTrue(evaluate(mut(lambda e: e["manifest"].update(version="v0.1.0"))))
    def test_manifest_not_generated(self):
        self.assertTrue(evaluate(mut(lambda e: e["manifest"].update(generated=False))))
    def test_artifact_sha_mismatch(self):
        self.assertTrue(evaluate(mut(lambda e: e["artifacts"][0].update(sha256="e"*64))))
    def test_missing_sidecar(self):
        self.assertTrue(evaluate(mut(lambda e: e.update(artifacts=e["artifacts"][:2]+e["artifacts"][3:]))))
    def test_ps1_private_repo(self):
        self.assertTrue(evaluate(mut(lambda e: e["ps1"].update(
            release_base="https://github.com/stickland1101/bridge/releases/download"))))
    def test_ps1_pinned_old(self):
        self.assertTrue(evaluate(mut(lambda e: e["ps1"].update(pinned_old_version=True))))
    def test_secret_missing(self):
        self.assertTrue(evaluate(mut(lambda e: e["secret"].update(present=[]))))
    def test_secret_leaked(self):
        self.assertTrue(evaluate(mut(lambda e: e["secret"].update(values_leaked=True))))
    def test_smoke_fail(self):
        self.assertTrue(evaluate(mut(lambda e: e["smoke"].update(anonymous_download_ok=False))))
    def test_smoke_version_mismatch(self):
        self.assertTrue(evaluate(mut(lambda e: e["smoke"].update(version_reported="v0.1.0"))))
    def test_cli_rc(self):
        g = os.path.join(os.path.dirname(os.path.abspath(__file__)), "winrelease_accept_guard.py")
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(GOOD, f); p = f.name
        self.assertEqual(subprocess.run([sys.executable, g, p]).returncode, 0)
        with open(p, "w") as f: f.write("{}")
        self.assertEqual(subprocess.run([sys.executable, g, p]).returncode, 1)
        with open(p, "w") as f: f.write("not json")
        self.assertEqual(subprocess.run([sys.executable, g, p]).returncode, 2)
if __name__ == "__main__": unittest.main()
