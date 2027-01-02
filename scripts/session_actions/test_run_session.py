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


class TestPatchUntracked(unittest.TestCase):
    """S5 regression: pi 新建 untracked 文件必须进 patch + envelope 文件清单."""

    def test_collect_patch_includes_untracked(self):
        import subprocess
        with tempfile.TemporaryDirectory() as d:
            def git(*a):
                subprocess.run(["git", "-C", d, "-c", "user.email=t@t",
                                "-c", "user.name=t", *a], check=True,
                               capture_output=True)
            git("init", "-q")
            with open(os.path.join(d, "tracked.txt"), "w") as f:
                f.write("old\n")
            git("add", "-A"); git("commit", "-qm", "init")
            with open(os.path.join(d, "tracked.txt"), "w") as f:
                f.write("new\n")
            with open(os.path.join(d, "brand_new.txt"), "w") as f:
                f.write("untracked-content\n")
            out = os.path.join(d, "session-out")
            patch, files = rs.collect_patch(d, out)
            self.assertIn("brand_new.txt", files)
            self.assertIn("tracked.txt", files)
            self.assertIn("untracked-content", patch)
            with open(os.path.join(out, "patch.diff")) as f:
                self.assertIn("untracked-content", f.read())


class TestSessionYmlConsistency(unittest.TestCase):
    """S4 wiring: staging 与线上 session.yml 单一真相守卫."""

    def test_session_yml_online_features(self):
        root = os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.abspath(__file__))))
        with open(os.path.join(root, ".github/workflows/session.yml")) as f:
            y = f.read()
        self.assertIn("push:", y)
        self.assertIn("feature-agent-test", y)
        self.assertIn("group: session-${{ inputs.task_id || github.sha }}", y)
        self.assertIn("load.stickland.top/v1", y)
        self.assertIn('"apiKey":"SESSION_PI_API_KEY"', y)


EMBED = ("写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/"
         "test-writing.md 全文\n")
SCEN = "| S1 | happy | g | w | t |\n| S2 | boundary | g | w | t |\n" \
       "| S3 | error | g | w | t |\n| S4 | wiring | g | w | t |\n" \
       "| S5 | regression | g | w | t |\n"
THEN = "then_hash: ec9350fc96eb5cbe50f29b7a0db3d66d8ca21a6d6dabf33864db01515f0998e6\n"


def _book(phase="red", embed=True, scen=True, then=True):
    return (f"phase: {phase}\n" + (EMBED if embed else "") +
            (SCEN if scen else "") + (THEN if then else "") + "任务正文\n")


class TestPhaseGate(unittest.TestCase):
    """S1-S3/S5: phase 输入+任务书门, 缺块 blocked 不调 pi."""

    def _run_book(self, book, phase="red"):
        d = tempfile.mkdtemp()
        with open(os.path.join(d, "task.md"), "w") as f:
            f.write(book)
        return rs.run(task_id="rgb-1", mode="pi", task_ref="task.md",
                      workspace=d, out_dir=os.path.join(d, "out"),
                      env={"SESSION_PI_API_KEY": "x"}, phase=phase)

    def test_missing_embed_blocked(self):
        e = self._run_book(_book(embed=False))
        self.assertEqual(e["verdict"], "blocked")
        self.assertIn("test-writing", e["blocked_reason"])

    def test_missing_scenarios_blocked(self):
        e = self._run_book(_book(scen=False))
        self.assertEqual(e["verdict"], "blocked")
        self.assertIn("场景表", e["blocked_reason"])

    def test_missing_then_hash_blocked(self):
        e = self._run_book(_book(then=False))
        self.assertEqual(e["verdict"], "blocked")
        self.assertIn("then_hash", e["blocked_reason"])

    def test_phase_mismatch_blocked(self):
        e = self._run_book(_book(phase="green"), phase="red")
        self.assertEqual(e["verdict"], "blocked")
        self.assertIn("phase", e["blocked_reason"])

    def test_invalid_phase_blocked(self):
        e = self._run_book(_book(phase="purple"), phase="purple")
        self.assertEqual(e["verdict"], "blocked")

    def test_phase_prompt_constraints(self):
        red = rs.phase_prompt("red", "正文")
        self.assertIn("只许写测试", red)
        self.assertIn("冻结清单", red)
        green = rs.phase_prompt("green", "正文")
        self.assertIn("禁改测试", green)
        blue = rs.phase_prompt("blue", "正文")
        self.assertIn("禁改测试", blue)
        self.assertIn("重构", blue)

    def test_phase_violation_classify(self):
        self.assertEqual(rs.phase_violations(
            "red", ["scripts/x/test_a.py"]), [])
        self.assertTrue(rs.phase_violations("red", ["scripts/x/a.py"]))
        self.assertTrue(rs.phase_violations(
            "green", ["scripts/x/test_a.py"]))
        self.assertEqual(rs.phase_violations("green", ["scripts/x/a.py"]), [])
        self.assertTrue(rs.phase_violations(
            "blue", ["tests/test_a.py"]))
        self.assertEqual(rs.phase_violations("blue", ["scripts/x/a.py"]), [])
        # 生成物不算违规 (red 真行 __pycache__ 误判回红)
        self.assertEqual(rs.phase_violations(
            "red", ["scripts/x/__pycache__/test_a.cpython-314.pyc"]), [])

    def test_dispatch_payload_phase(self):
        p = rs.dispatch_payload("t-1", "tasks/t.md", "pi", "", 30,
                                phase="green")
        self.assertEqual(p["inputs"]["phase"], "green")

class TestEnvelopeSchemaP03(unittest.TestCase):
    """P0-3 envelope 机器门 schema: change_kind=infra 必需 integration/acceptance/regression.
    S1 happy/S2 boundary/S3 error/S4 wiring/S5 regression (then_hash 950e2f7a)."""

    def _smoke(self, d, **kw):
        return rs.run(task_id="actions-envelope-schema-p03", mode="smoke",
                      task_ref="", workspace=d,
                      out_dir=os.path.join(d, "out"), env={}, **kw)

    def test_s1_envelope_r10_fields(self):
        with tempfile.TemporaryDirectory() as d:
            env = self._smoke(d, owner="f96201d9", base_sha="2c6cd4fa",
                              then_hash="950e2f7a", change_kind="infra")
            self.assertEqual(env["row_id"], "actions-envelope-schema-p03")
            self.assertEqual(env["owner"], "f96201d9")
            self.assertEqual(env["base_sha"], "2c6cd4fa")
            self.assertEqual(env["then_hash"], "950e2f7a")
            self.assertEqual(env["change_kind"], "infra")
            self.assertTrue(all(isinstance(t, dict) and
                                {"type", "cmd", "rc", "evidence"} <= set(t)
                                for t in env["test_types"]))
            self.assertEqual({t["type"] for t in env["test_types"]},
                             {"integration", "acceptance", "regression"})
            for k in ("coverage", "delta", "successor", "ci", "rgb"):
                self.assertIn(k, env)
            self.assertIn("caller_refs", env["wiring"])
            kinds = {s["kind"] for s in env["coverage"]["scenarios"]}
            self.assertTrue({"happy", "boundary", "error", "wiring",
                             "regression"} <= kinds)
            self.assertTrue(env["coverage"]["true_row_keywords"])

    def test_s2_placeholders_no_pi_run_id(self):
        with tempfile.TemporaryDirectory() as d:
            env = rs.run(task_id="x-1", mode="smoke", task_ref="",
                         workspace=d, out_dir=os.path.join(d, "out"),
                         env={"GITHUB_RUN_ID": "999", "GITHUB_SHA": "abc"})
            self.assertIsNone(env["ci"]["run_id"])
            self.assertIsNone(env["ci"]["ok"])
            for stage in ("red", "green", "blue"):
                self.assertIsNone(env["rgb"][stage]["run_id"])
            self.assertNotIn("run_id", env)

    def test_s3_s5_verdict_closed_set(self):
        self.assertEqual(set(rs.VERDICTS),
                         {"红", "绿", "蓝", "blocked", "smoke_ok"})
        with tempfile.TemporaryDirectory() as d:
            env = rs.run(task_id="pi-2", mode="pi", task_ref="",
                         workspace=d, out_dir=os.path.join(d, "out"), env={})
            self.assertEqual(env["verdict"], "blocked")
            self.assertTrue(env["blocked_on"])
            self.assertTrue(env["blocked_deadline"])

    def test_s4_dispatch_payload_carries_row_inputs(self):
        p = rs.dispatch_payload("r-1", "docs/x.md", "pi", "", 30,
                                owner="f96201d9", base_sha="abc123",
                                then_hash="950e2f7a", change_kind="infra")
        self.assertEqual(p["inputs"]["owner"], "f96201d9")
        self.assertEqual(p["inputs"]["then_hash"], "950e2f7a")
        self.assertEqual(p["ref"], "feature-agent-test")

    def test_s3_parallel_blocked_and_unknown_mode(self):
        with tempfile.TemporaryDirectory() as d:
            env = rs.run_parallel(task_id="par-pi", mode="pi", parallel=2,
                                  workspace=d, out_dir=os.path.join(d, "o1"),
                                  env={}, owner="f96201d9")
            self.assertEqual(env["verdict"], "blocked")
            self.assertEqual(env["owner"], "f96201d9")
            env = rs.run_parallel(task_id="par-x", mode="bogus", parallel=2,
                                  workspace=d, out_dir=os.path.join(d, "o2"),
                                  env={})
            self.assertEqual(env["verdict"], "blocked")

    def test_s4_cli_main_smoke(self):
        with tempfile.TemporaryDirectory() as d:
            rc = rs.main(["--task-id", "cli-smoke", "--mode", "smoke",
                          "--owner", "f96201d9", "--base-sha", "2c6cd4fa",
                          "--then-hash", "950e2f7a",
                          "--out-dir", os.path.join(d, "out")])
            self.assertEqual(rc, 0)
            with open(os.path.join(d, "out", "envelope.json")) as f:
                self.assertEqual(json.load(f)["row_id"], "cli-smoke")
