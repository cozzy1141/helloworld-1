import unittest
from folder_breaker import judge, main_rc

def f(folder, success=0, noext=0, cancelled=0, cs=0, ct=0):
    return {"folder": folder, "success": success, "noext": noext,
            "cancelled": cancelled, "canary_success": cs, "canary_total": ct}

class TestFolderBreaker(unittest.TestCase):
    def test_74_healthy_closed(self):
        r = judge([f(74, success=7)])
        self.assertEqual(r[0]["verdict"], "closed"); self.assertEqual(main_rc(r), 0)
    def test_91_all_dead_open(self):
        r = judge([f(91, noext=3, cancelled=2)])
        self.assertEqual(r[0]["verdict"], "open"); self.assertEqual(main_rc(r), 1)
    def test_canary_double_proof_recoverable(self):
        r = judge([f(91, noext=3, cancelled=2, cs=2, ct=2)])
        self.assertEqual(r[0]["verdict"], "recoverable")
    def test_canary_one_dead_stays_open(self):
        r = judge([f(30, noext=4, cs=1, ct=2)])
        self.assertEqual(r[0]["verdict"], "open")
    def test_canary_in_progress_half_open(self):
        r = judge([f(91, noext=4, cs=1, ct=1)])
        self.assertEqual(r[0]["verdict"], "half_open")
    def test_insufficient_samples_unknown(self):
        r = judge([f(30, success=2)])
        self.assertEqual(r[0]["verdict"], "UNKNOWN"); self.assertEqual(main_rc(r), 3)
    def test_mixed_rc_open_wins(self):
        r = judge([f(74, success=7), f(91, noext=5), f(30, success=1)])
        self.assertEqual(main_rc(r), 1)
    def test_missing_field_unknown(self):
        r = judge([{"folder": 74}])
        self.assertEqual(r[0]["verdict"], "UNKNOWN")

if __name__ == "__main__":
    unittest.main()
