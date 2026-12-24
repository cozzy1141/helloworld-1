import json, os, subprocess, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import piacp_guard as g

EXPECTED = "3a806950" + "0" * 56
OLD = "1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549"

class TestReconcile(unittest.TestCase):
    def test_match_green(self):
        r = g.reconcile(bundle_sha=EXPECTED, manifest_sha=EXPECTED)
        self.assertTrue(r["ok"], r)
    def test_old_bundle_red(self):
        r = g.reconcile(bundle_sha=OLD, manifest_sha=EXPECTED)
        self.assertFalse(r["ok"])
        self.assertIn("mismatch", " ".join(r["failures"]))
    def test_missing_sha_red(self):
        for b, m in [(None, EXPECTED), (EXPECTED, None), ("", ""), ("xyz", EXPECTED)]:
            self.assertFalse(g.reconcile(bundle_sha=b, manifest_sha=m)["ok"], (b, m))
    def test_prefix_only_red(self):
        # 前缀相同不算对账通过，必须全长 sha256
        self.assertFalse(g.reconcile(bundle_sha=EXPECTED[:8], manifest_sha=EXPECTED)["ok"])

class TestOverride(unittest.TestCase):
    def _write(self, obj):
        fd, p = tempfile.mkstemp(suffix=".json"); os.close(fd)
        with open(p, "w") as f: json.dump(obj, f)
        return p
    def test_no_override_green(self):
        self.assertTrue(g.check_override("/nonexistent/artifacts.json")["ok"])
        self.assertTrue(g.check_override(self._write({"other": {}}))["ok"])
    def test_piacp_override_red(self):
        for obj in ({"pi-acp-pkg": {"sha256": OLD}},
                    {"artifacts": {"pi-acp-pkg.cjs": OLD}},
                    {"pi-acp": OLD}):
            r = g.check_override(self._write(obj))
            self.assertFalse(r["ok"], obj)
    def test_unparseable_override_red(self):
        fd, p = tempfile.mkstemp(); os.close(fd)
        with open(p, "w") as f: f.write("{not json")
        self.assertFalse(g.check_override(p)["ok"])

class TestEnsureChecklist(unittest.TestCase):
    GOOD = {"ensure_rc": 0, "override_removed": True,
            "spawn_ensure_failures_after": 0,
            "bundle_sha": EXPECTED, "manifest_sha": EXPECTED,
            "features": ["turnLength", "BRIDGE_LANE"]}
    def test_good_green(self):
        self.assertTrue(g.ensure_checklist(dict(self.GOOD))["ok"])
    def test_each_gap_red(self):
        for k, v in [("ensure_rc", 3), ("override_removed", False),
                     ("spawn_ensure_failures_after", 87),
                     ("bundle_sha", OLD), ("features", [])]:
            ev = dict(self.GOOD); ev[k] = v
            self.assertFalse(g.ensure_checklist(ev)["ok"], k)
    def test_missing_evidence_red(self):
        self.assertFalse(g.ensure_checklist({})["ok"])
        self.assertFalse(g.ensure_checklist(None)["ok"])

class TestBundleFeatures(unittest.TestCase):
    def test_old_bundle_features_red(self):
        r = g.check_bundle_bytes(b"old bundle without markers")
        self.assertFalse(r["ok"])
    def test_new_bundle_features_green(self):
        r = g.check_bundle_bytes(b"...turnLength...BRIDGE_LANE...")
        self.assertTrue(r["ok"], r)

class TestCli(unittest.TestCase):
    def test_cli_current_state_red(self):
        # 现行实测样本：源仓旧 sha vs manifest 期望 -> rc1
        p = subprocess.run([sys.executable, "piacp_guard.py", "reconcile",
                            "--bundle-sha", OLD, "--manifest-sha", EXPECTED],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
        self.assertIn("FAIL", p.stdout)
    def test_cli_match_rc0(self):
        p = subprocess.run([sys.executable, "piacp_guard.py", "reconcile",
                            "--bundle-sha", EXPECTED, "--manifest-sha", EXPECTED],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

if __name__ == "__main__":
    unittest.main()
