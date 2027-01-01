"""session-actions 红测: change_kind=infra (集成/验收/回归).
场景: Given workflow_dispatch 输入, When runner 执行, Then envelope 落盘且 verdict 闭集;
pi 模式无 secret 必须 blocked fail-closed; task_ref 逃逸工作区必须拒绝.
"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_session as rs  # noqa: E402


class TestValidate(unittest.TestCase):
    def test_task_id_regex(self):
        self.assertTrue(rs.valid_task_id("reuse-7-usage"))
        self.assertFalse(rs.valid_task_id("../evil"))
        self.assertFalse(rs.valid_task_id("a b;rm"))
        self.assertFalse(rs.valid_task_id(""))

    def test_timeout_cap(self):
        self.assertEqual(rs.cap_timeout(10), 10)
        self.assertEqual(rs.cap_timeout(9999), rs.MAX_TIMEOUT_MIN)
        self.assertEqual(rs.cap_timeout(0), 1)

    def test_task_ref_escape_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                rs.resolve_task_ref(d, "../outside.md")
            with self.assertRaises(ValueError):
                rs.resolve_task_ref(d, "https://example.com/x.md")


class TestSmoke(unittest.TestCase):
    def test_smoke_envelope(self):
        with tempfile.TemporaryDirectory() as d:
            env = rs.run(task_id="smoke-1", mode="smoke", task_ref="",
                         workspace=d, out_dir=os.path.join(d, "out"),
                         env={})
            self.assertEqual(env["verdict"], "smoke_ok")
            self.assertEqual(env["task_id"], "smoke-1")
            with open(os.path.join(d, "out", "envelope.json")) as f:
                self.assertEqual(json.load(f)["verdict"], "smoke_ok")

    def test_pi_without_secret_blocked(self):
        with tempfile.TemporaryDirectory() as d:
            env = rs.run(task_id="pi-1", mode="pi", task_ref="",
                         workspace=d, out_dir=os.path.join(d, "out"),
                         env={})
            self.assertEqual(env["verdict"], "blocked")
            self.assertIn("SESSION_PI_API_KEY", env["blocked_reason"])

    def test_dispatch_payload(self):
        p = rs.dispatch_payload("t-1", "docs/x.md", "smoke", "", 30)
        self.assertEqual(p["inputs"]["task_id"], "t-1")
        self.assertEqual(p["inputs"]["mode"], "smoke")


if __name__ == "__main__":
    unittest.main()


class TestParallelCanary(unittest.TestCase):
    def test_parallel_smoke_aggregate(self):
        with tempfile.TemporaryDirectory() as d:
            env = rs.run_parallel(task_id="par-1", mode="smoke", parallel=4,
                                  workspace=d, out_dir=os.path.join(d, "out"),
                                  env={})
            self.assertEqual(env["verdict"], "smoke_ok")
            self.assertEqual(env["parallel"], 4)
            self.assertEqual(len(env["workers"]), 4)
            self.assertGreater(env["wall_s"], 0)

    def test_canary_sweep_sweet_spot(self):
        with tempfile.TemporaryDirectory() as d:
            env = rs.canary_sweep(task_id="can-1", levels=[1, 2, 4],
                                  workspace=d, out_dir=os.path.join(d, "out"))
            self.assertEqual(env["verdict"], "smoke_ok")
            self.assertEqual(len(env["sweep"]), 3)
            self.assertIn(env["sweet_spot"], [1, 2, 4])


class TestBudget(unittest.TestCase):
    def test_budget_gate(self):
        import budget
        self.assertTrue(budget.check(traffic_gb=2.0, image_gb=0.7,
                                     disk_used_pct=36)["ok"])
        self.assertFalse(budget.check(traffic_gb=9.8, image_gb=0.7,
                                      disk_used_pct=36)["ok"])
        self.assertFalse(budget.check(traffic_gb=1.0, image_gb=0.7,
                                      disk_used_pct=75)["ok"])
