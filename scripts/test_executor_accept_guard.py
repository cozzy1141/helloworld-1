import copy, unittest
from executor_accept_guard import evaluate

GOOD = {
 "window_start": "2026-12-25T12:00:00+08:00", "deployed_at": "2026-12-25T11:00:00+08:00",
 "cnb_build": {"success": True, "image_digest": "sha256:" + "a"*64, "image_tag": "sha-0b25955"},
 "versions": {"go": "go1.27.5", "go_min": "go1.27", "chromium": "131.0.6778.85", "chromium_min_major": 120},
 "volume": {"baseline_mb": 800, "current_mb": 900, "delta_budget_mb": 150, "layers": 32, "max_layers": 40},
 "smoke": {"session_backend": "executor", "go_build_ok": True, "go_vet_ok": True,
           "chromium_headless_ok": True, "chromium_dump_dom_ok": True},
}
def mut(fn):
    ev = copy.deepcopy(GOOD); fn(ev); return ev

class T(unittest.TestCase):
    def test_good(self): self.assertEqual(evaluate(GOOD), [])
    def test_empty(self): self.assertTrue(evaluate({}))
    def test_window_before_deploy(self):
        self.assertTrue(evaluate(mut(lambda e: e.update(window_start="2026-12-25T10:00:00+08:00"))))
    def test_build_failed(self):
        self.assertTrue(evaluate(mut(lambda e: e["cnb_build"].update(success=False))))
    def test_digest_bad(self):
        self.assertTrue(evaluate(mut(lambda e: e["cnb_build"].update(image_digest="latest"))))
    def test_go_old(self):
        self.assertTrue(evaluate(mut(lambda e: e["versions"].update(go="go1.21.0"))))
    def test_chromium_old(self):
        self.assertTrue(evaluate(mut(lambda e: e["versions"].update(chromium="119.0.0.0"))))
    def test_delta_over(self):
        self.assertTrue(evaluate(mut(lambda e: e["volume"].update(current_mb=1000))))
    def test_no_baseline(self):
        self.assertTrue(evaluate(mut(lambda e: e["volume"].pop("baseline_mb"))))
    def test_layers_over(self):
        self.assertTrue(evaluate(mut(lambda e: e["volume"].update(layers=41))))
    def test_go_build_fail(self):
        self.assertTrue(evaluate(mut(lambda e: e["smoke"].update(go_build_ok=False))))
    def test_chromium_fail(self):
        self.assertTrue(evaluate(mut(lambda e: e["smoke"].update(chromium_headless_ok=False))))
    def test_not_dict(self): self.assertTrue(evaluate([]))

if __name__ == "__main__": unittest.main()
