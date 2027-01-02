"""actions-session-relay 红测: checkpoint 指针兼容 + 执行机内存面.
change_kind=resilience (集成/混沌/回归). S9 runner 探针入 envelope;
S10 RSS 峰值采样超阈值预警不杀; S11 parallel 上限公式样本不足 UNKNOWN.
"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_session as rs  # noqa: E402

CP = {"task_id": "relay-1", "phase": "green", "done": ["red frozen"],
      "blocked": [], "next": ["implement"], "patch_ref": "artifact:x/p.diff",
      "attempt": 1, "updated_at": "2027-01-02T08:00:00Z"}


class TestCheckpointCompat(unittest.TestCase):
    def test_dispatch_payload_checkpoint_optional(self):
        p = rs.dispatch_payload("t-1", "docs/x.md", "smoke", "", 30)
        self.assertNotIn("checkpoint_ref", p["inputs"])  # 现契约不破坏
        p = rs.dispatch_payload("t-1", "docs/x.md", "smoke", "", 30,
                                checkpoint_ref="tasks/cp.json")
        self.assertEqual(p["inputs"]["checkpoint_ref"], "tasks/cp.json")

    def test_validate_and_rebuild(self):
        self.assertEqual(rs.validate_checkpoint(CP), [])
        self.assertTrue(rs.validate_checkpoint({**CP, "phase": "purple"}))
        self.assertTrue(rs.validate_checkpoint({**CP, "next": []}))
        self.assertTrue(rs.validate_checkpoint({**CP, "attempt": 4}))
        ctx = rs.rebuild_context(CP, "# task\nDo it.")
        for want in ("relay-1", "不要重做", "red frozen", "implement",
                     "artifact:x/p.diff", "Do it"):
            self.assertIn(want, ctx)

    def test_run_with_checkpoint_ref_envelope(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "cp.json"), "w") as f:
                json.dump(CP, f)
            env = rs.run(task_id="relay-1", mode="smoke", task_ref="",
                         workspace=d, out_dir=os.path.join(d, "out"), env={},
                         checkpoint_ref="cp.json")
            self.assertEqual(env["verdict"], "smoke_ok")
            self.assertEqual(env["checkpoint_ref"], "cp.json")
            self.assertEqual(env["relay_attempt"], 1)

    def test_run_invalid_checkpoint_blocked_not_blank(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "cp.json"), "w") as f:
                json.dump({**CP, "next": []}, f)
            env = rs.run(task_id="relay-1", mode="smoke", task_ref="",
                         workspace=d, out_dir=os.path.join(d, "out"), env={},
                         checkpoint_ref="cp.json")
            self.assertEqual(env["verdict"], "blocked")
            self.assertIn("checkpoint", env["blocked_reason"])


class TestRunnerMemory(unittest.TestCase):
    def test_parse_meminfo_and_probe(self):
        total, avail = rs.parse_meminfo(
            "MemTotal:       16384000 kB\nMemAvailable:   8192000 kB\n")
        self.assertEqual((total, avail), (16000, 8000))
        probe = rs.runner_probe()
        self.assertGreater(probe["runner_mem_total_mb"], 0)
        self.assertGreater(probe["runner_mem_avail_mb"], 0)
        self.assertGreaterEqual(probe["runner_cpu_cores"], 1)

    def test_smoke_envelope_memory_fields(self):
        with tempfile.TemporaryDirectory() as d:
            env = rs.run(task_id="smoke-mem", mode="smoke", task_ref="",
                         workspace=d, out_dir=os.path.join(d, "out"), env={})
            for k in ("runner_mem_total_mb", "runner_mem_avail_mb",
                      "runner_cpu_cores", "session_rss_peak_mb"):
                self.assertIn(k, env)
                self.assertGreater(env[k], 0, k)
            self.assertIn("parallel_limit", env)
            # 单样本不足: UNKNOWN 不编上限
            self.assertEqual(env["parallel_limit"]["state"], "UNKNOWN")

    def test_parallel_limit_formula(self):
        r = rs.parallel_limit(14000, 1000, samples=3, safety=0.7)
        self.assertEqual((r["state"], r["limit"]), ("ok", 9))
        self.assertEqual(rs.parallel_limit(14000, 1000, samples=1)["state"],
                         "UNKNOWN")
        self.assertEqual(rs.parallel_limit(0, 1000, samples=9)["state"],
                         "UNKNOWN")

    def test_process_tree_rss_self(self):
        self.assertGreater(rs.process_tree_rss_mb(os.getpid()), 0)


if __name__ == "__main__":
    unittest.main()
