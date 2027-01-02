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



class TestBddEnvelope(unittest.TestCase):
    # actions-bdd-machine S1/S2/S3/S5: envelope BDD 字段与改判
    SCEN = [
        {"id": "S1", "kind": "happy", "given": "g", "when": "w",
         "then": "done", "red_cards": 0},
        {"id": "S6", "kind": "behavior", "given": "g", "when": "w",
         "then": "visible", "red_cards": 0},
        {"id": "S7", "kind": "lifecycle", "given": "g", "when": "w",
         "then": "removed blocked", "red_cards": 0},
        {"id": "S8", "kind": "presentation", "given": "g", "when": "w",
         "then": "neutral", "red_cards": 0},
    ]

    def _setup(self, d, trace=None, scen=None, phase="green"):
        import resolve_task as rt
        scen = self.SCEN if scen is None else scen
        trace = ({s["id"]: ["test_" + s["id"].lower()] for s in scen}
                 if trace is None else trace)
        os.makedirs(os.path.join(d, "scenarios"), exist_ok=True)
        os.makedirs(os.path.join(d, "tasks"), exist_ok=True)
        os.makedirs(os.path.join(d, "bin"), exist_ok=True)
        with open(os.path.join(d, "scenarios/row-1.scenarios.json"),
                  "w") as f:
            json.dump({"row_id": "row-1", "author": "bdd-author",
                       "change_kind": "infra", "scenarios": scen,
                       "trace": trace}, f)
        task = ("---\ntask_id: row-1\nphase: %s\n"
                "scenario_ref: scenarios/row-1.scenarios.json\n"
                "then_hash: %s\nchange_kind: infra\n"
                "scenario_author: bdd-author\nexecutor: pi-executor\n"
                "---\nReply done. Do not edit files.\n"
                % (phase, rt.then_hash(scen)))
        with open(os.path.join(d, "tasks/row-1.md"), "w") as f:
            f.write(task)
        pi = os.path.join(d, "bin", "pi")
        with open(pi, "w") as f:
            f.write("#!/bin/sh\necho pi-ok\n")
        os.chmod(pi, 0o755)
        env = {"SESSION_PI_API_KEY": "test-key",
               "PATH": os.path.join(d, "bin") + ":" + os.environ["PATH"]}
        return env

    def test_done_full_coverage_envelope_fields(self):
        with tempfile.TemporaryDirectory() as d:
            env = self._setup(d)
            e = rs.run(task_id="row-1", mode="pi",
                       task_ref="tasks/row-1.md", workspace=d,
                       out_dir=os.path.join(d, "out"), env=env)
            self.assertEqual(e["verdict"], "done", e)
            self.assertEqual(e["phase"], "green")
            self.assertEqual(e["scenario_ref"],
                             "scenarios/row-1.scenarios.json")
            self.assertTrue(e["then_hash"])
            self.assertEqual(e["change_kind"], "infra")
            self.assertEqual(e["scenario_count"], 4)
            self.assertEqual(e["trace_bound"], 4)
            self.assertEqual(e["trace_total"], 4)
            self.assertEqual(e["trace_coverage"], 100.0)
            self.assertEqual(e["author"], "bdd-author")
            self.assertTrue(e["pi_started"])

    def test_partial_coverage_unverified_not_done(self):
        with tempfile.TemporaryDirectory() as d:
            env = self._setup(d, trace={"S1": ["t1"]})
            e = rs.run(task_id="row-1", mode="pi",
                       task_ref="tasks/row-1.md", workspace=d,
                       out_dir=os.path.join(d, "out"), env=env)
            self.assertEqual(e["verdict"], "unverified", e)
            self.assertEqual(e["trace_coverage"], 25.0)
            self.assertTrue(e["pi_started"])

    def test_missing_kinds_blocked_pi_not_started(self):
        with tempfile.TemporaryDirectory() as d:
            env = self._setup(d, scen=[self.SCEN[0]])
            e = rs.run(task_id="row-1", mode="pi",
                       task_ref="tasks/row-1.md", workspace=d,
                       out_dir=os.path.join(d, "out"), env=env)
            self.assertEqual(e["verdict"], "blocked", e)
            self.assertFalse(e["pi_started"])
            self.assertIn("S6", e["bdd_block_reason"])

    def test_legacy_canary_not_blocked(self):
        with tempfile.TemporaryDirectory() as d:
            env = self._setup(d)
            with open(os.path.join(d, "canary-task.md"), "w") as f:
                f.write("Reply ok.\n")
            e = rs.run(task_id="canary-1", mode="pi",
                       task_ref="canary-task.md", workspace=d,
                       out_dir=os.path.join(d, "out"), env=env)
            self.assertEqual(e["verdict"], "done", e)
            self.assertEqual(e["scenario_count"], 0)
            self.assertTrue(e["pi_started"])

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
