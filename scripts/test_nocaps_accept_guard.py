import copy, unittest
from nocaps_accept_guard import evaluate

GOOD = {
 "deployed_at": "2026-12-25T10:00:00+08:00",
 "window": {"start": "2026-12-25T10:05:00+08:00", "end": "2026-12-25T11:05:00+08:00"},
 "max_load_per_cpu": {s: {"save_value": 0, "save_ok": True, "readback": 0}
                      for s in ("local", "remote", "leased")},
 "finite_still_works": {"save_value": 1.5, "save_ok": True, "readback": 1.5},
 "unlimited_effective": {"probe_load_per_cpu": 2.5, "admitted": True, "gate_block_events": 0},
 "negative_rejected": {"attempts": 3, "rejected": 3, "readback_unchanged": True},
 "dash_inputs": {"total": 33, "cap": 9, "noncap": 24, "unclassified": 0,
                 "cap_value_nonzero": 0, "cap_min_positive": 0,
                 "cap_has_max": 0, "js_fallback_nonzero": 0},
}

def mut(fn):
    ev = copy.deepcopy(GOOD); fn(ev); return ev

class T(unittest.TestCase):
    def test_good(self): self.assertEqual(evaluate(GOOD), [])
    def test_empty_red(self): self.assertTrue(evaluate({}))
    def test_window_before_deploy(self):
        self.assertTrue(evaluate(mut(lambda e: e["window"].update(start="2026-12-25T09:00:00+08:00"))))
    def test_zero_not_saved(self):
        self.assertTrue(evaluate(mut(lambda e: e["max_load_per_cpu"]["remote"].update(save_ok=False))))
    def test_zero_readback_filled(self):  # 回填 ||1 复活
        self.assertTrue(evaluate(mut(lambda e: e["max_load_per_cpu"]["local"].update(readback=1))))
    def test_segment_missing(self):
        self.assertTrue(evaluate(mut(lambda e: e["max_load_per_cpu"].pop("leased"))))
    def test_unlimited_not_effective(self):
        self.assertTrue(evaluate(mut(lambda e: e["unlimited_effective"].update(admitted=False))))
    def test_gate_still_blocks(self):
        self.assertTrue(evaluate(mut(lambda e: e["unlimited_effective"].update(gate_block_events=2))))
    def test_negative_accepted(self):
        self.assertTrue(evaluate(mut(lambda e: e["negative_rejected"].update(rejected=2))))
    def test_unclassified_input(self):
        self.assertTrue(evaluate(mut(lambda e: e["dash_inputs"].update(unclassified=1, total=34))))
    def test_input_count_drift(self):
        self.assertTrue(evaluate(mut(lambda e: e["dash_inputs"].update(total=32))))
    def test_cap_default_nonzero(self):
        self.assertTrue(evaluate(mut(lambda e: e["dash_inputs"].update(cap_value_nonzero=1))))

if __name__ == "__main__": unittest.main()
