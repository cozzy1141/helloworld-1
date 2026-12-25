import json, os, subprocess, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from instabox_collect import collect, CRITERIA

class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
    def src(self, name, obj):
        p = os.path.join(self.d, name + ".json")
        with open(p, "w") as f: json.dump(obj, f)
        return p
    def test_missing_source_unknown_not_zero(self):
        out = collect({})
        for c in CRITERIA:
            self.assertEqual(out["criteria"][c]["status"], "UNKNOWN")
            self.assertNotIn("0", str(out["criteria"][c].get("status")))
    def test_pass_source_carried(self):
        p = self.src("shadow_deployed", {"status": "PASS", "evidence": "bec55ff"})
        out = collect({"shadow_deployed": p})
        self.assertEqual(out["criteria"]["shadow_deployed"]["status"], "PASS")
    def test_plaintext_rejected(self):
        p = self.src("cred_probe", {"status": "PASS", "api_key": "x"})
        with self.assertRaises(ValueError):
            collect({"cred_probe": p})
    def test_garbage_status_unknown(self):
        p = self.src("provider_merged", {"status": "maybe"})
        out = collect({"provider_merged": p})
        self.assertEqual(out["criteria"]["provider_merged"]["status"], "UNKNOWN")
    def test_deadline_annotation(self):
        out = collect({}, now="2026-12-25T12:00:00+08:00")
        self.assertEqual(out["evaluated_at"], "2026-12-25T12:00:00+08:00")
        self.assertIn("2026-12-25T18:00:00+08:00", out["_collector"]["deadline"])
        self.assertFalse(out["_collector"]["past_deadline"])
        out2 = collect({}, now="2026-12-25T19:00:00+08:00")
        self.assertTrue(out2["_collector"]["past_deadline"])
    def test_missing_file_unknown(self):
        out = collect({"decision_log": "/nonexistent/x.json"})
        self.assertEqual(out["criteria"]["decision_log"]["status"], "UNKNOWN")
    def test_cli(self):
        p = self.src("shadow_deployed", {"status": "PASS"})
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "instabox_collect.py"),
                            "--source", f"shadow_deployed={p}"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["criteria"]["shadow_deployed"]["status"], "PASS")
if __name__ == "__main__":
    unittest.main()
