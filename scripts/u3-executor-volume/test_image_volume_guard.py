import json, subprocess, sys, tempfile, os
import unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from image_volume_guard import evaluate, slimming_advice

MB = 1024*1024
def img(total_mb, layers):
    return {"size_bytes": total_mb*MB,
            "layers": [{"digest": f"sha256:{i:064d}", "size_bytes": s*MB, "created_by": c}
                       for i, (s, c) in enumerate(layers)]}

BASE = img(800, [(300, "apk add chromium"), (250, "COPY go"), (250, "base")])

class TestVolumeGuard(unittest.TestCase):
    def test_within_budget_pass(self):
        cur = img(880, [(320, "apk add chromium"), (260, "COPY go"), (300, "base")])
        r = evaluate(BASE, cur, delta_budget_mb=150, max_layers=40)
        self.assertTrue(r["ok"], r)

    def test_delta_over_budget_red(self):
        cur = img(1100, [(500, "apk add chromium"), (350, "COPY go"), (250, "base")])
        r = evaluate(BASE, cur, delta_budget_mb=150, max_layers=40)
        self.assertFalse(r["ok"])
        self.assertTrue(any("delta" in f for f in r["failures"]))

    def test_largest_layer_located(self):
        cur = img(1100, [(500, "apk add chromium"), (350, "COPY go"), (250, "base")])
        r = evaluate(BASE, cur, delta_budget_mb=150, max_layers=40)
        self.assertIn("chromium", r["largest_layer"]["created_by"])
        self.assertEqual(r["largest_layer"]["size_mb"], 500)

    def test_layer_count_over_red(self):
        cur = img(810, [(20, f"layer{i}") for i in range(41)])
        r = evaluate(BASE, cur, delta_budget_mb=150, max_layers=40)
        self.assertFalse(r["ok"])
        self.assertTrue(any("layers" in f for f in r["failures"]))

    def test_missing_baseline_fail_closed(self):
        r = evaluate(None, BASE, delta_budget_mb=150, max_layers=40)
        self.assertFalse(r["ok"])

    def test_shrink_passes(self):
        cur = img(700, [(300, "apk add chromium"), (200, "COPY go"), (200, "base")])
        r = evaluate(BASE, cur, delta_budget_mb=150, max_layers=40)
        self.assertTrue(r["ok"], r)
        self.assertLess(r["delta_mb"], 0)

    def test_slimming_advice_go_and_chromium(self):
        cur = img(1400, [(600, "apk add chromium nss"), (500, "COPY /usr/local/go"), (300, "base")])
        adv = slimming_advice(cur)
        text = " ".join(adv).lower()
        self.assertIn("go", text)
        self.assertIn("chromium", text)

    def test_cli_rc(self):
        cur = img(1100, [(500, "apk add chromium"), (350, "COPY go"), (250, "base")])
        with tempfile.TemporaryDirectory() as d:
            b, c = os.path.join(d, "b.json"), os.path.join(d, "c.json")
            json.dump(BASE, open(b, "w")); json.dump(cur, open(c, "w"))
            p = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "image_volume_guard.py"),
                                "--baseline", b, "--current", c, "--delta-budget-mb", "150"],
                               capture_output=True, text=True)
            self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
            self.assertIn("slim", p.stdout.lower())

if __name__ == "__main__":
    unittest.main()
