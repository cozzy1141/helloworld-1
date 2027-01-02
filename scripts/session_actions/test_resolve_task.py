#!/usr/bin/env python3
"""resolve_task 契约测: push diff tasks/*.md -> task_id/task_ref.

场景: S1 happy 单 tasks 文件; S2 boundary 多文件取最新/无 tasks;
S3 error 畸形 task_id/frontmatter; S4 wiring 真 git 仓 diff;
S5 regression canary 兼容 (无 tasks 时 found=false, workflow 回退 canary).
change_kind=infra, 必需类 集成/验收/回归 (+单元).
"""
import os
import subprocess
import tempfile
import unittest

import resolve_task as rt


class ParseTaskId(unittest.TestCase):
    def test_frontmatter_wins(self):
        content = "---\ntask_id: dash-actions-accounts\n---\n正文\n"
        self.assertEqual(
            rt.parse_task_id(content, "tasks/other-1234abcd.md"),
            "dash-actions-accounts")

    def test_first_line_task_id(self):
        self.assertEqual(
            rt.parse_task_id("task_id: plan-81\n正文", "tasks/x.md"),
            "plan-81")

    def test_filename_strips_dispatch_suffix(self):
        # backend dispatch_id = taskID + "-" + 8hex, 文件名即 dispatch_id
        self.assertEqual(
            rt.parse_task_id("# canary\n", "tasks/dash-canary-1a2b3c4d.md"),
            "dash-canary")

    def test_filename_plain(self):
        self.assertEqual(rt.parse_task_id("", "tasks/plan-81.md"), "plan-81")

    def test_invalid_frontmatter_falls_back_to_filename(self):
        content = "---\ntask_id: ../evil\n---\n"
        self.assertEqual(
            rt.parse_task_id(content, "tasks/ok-task-deadbeef.md"),
            "ok-task")


class PickLatest(unittest.TestCase):
    def test_newest_by_commit_time(self):
        items = [("tasks/a-11111111.md", 100), ("tasks/b-22222222.md", 200),
                 ("tasks/c-33333333.md", 150)]
        self.assertEqual(rt.pick_latest(items), "tasks/b-22222222.md")

    def test_empty(self):
        self.assertEqual(rt.pick_latest([]), "")


class GitDiffWiring(unittest.TestCase):
    def _git(self, cwd, *args):
        subprocess.run(["git", "-C", cwd, "-c", "user.email=t@t",
                        "-c", "user.name=t", *args],
                       check=True, capture_output=True)

    def _sha(self, cwd):
        return subprocess.check_output(
            ["git", "-C", cwd, "rev-parse", "HEAD"], text=True).strip()

    def test_push_diff_finds_new_task(self):
        with tempfile.TemporaryDirectory() as d:
            self._git(d, "init", "-q")
            open(os.path.join(d, "canary-task.md"), "w").write("canary\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "base")
            before = self._sha(d)
            os.makedirs(os.path.join(d, "tasks"))
            open(os.path.join(d, "tasks/dash-canary-1a2b3c4d.md"), "w").write(
                "# actions canary\nReply verdict=done.\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "dispatch")
            out = rt.resolve(d, before, self._sha(d))
            self.assertEqual(out["found"], "true")
            self.assertEqual(out["task_id"], "dash-canary")
            self.assertEqual(out["task_ref"],
                             "tasks/dash-canary-1a2b3c4d.md")
            self.assertEqual(out["bdd_blocked"], "false")

    def test_no_task_change_not_found(self):
        with tempfile.TemporaryDirectory() as d:
            self._git(d, "init", "-q")
            open(os.path.join(d, "README.md"), "w").write("x\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "base")
            before = self._sha(d)
            open(os.path.join(d, "README.md"), "w").write("y\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "docs")
            self.assertEqual(rt.resolve(d, before, self._sha(d))["found"],
                             "false")

    def test_zero_before_falls_back_to_head_commit(self):
        with tempfile.TemporaryDirectory() as d:
            self._git(d, "init", "-q")
            os.makedirs(os.path.join(d, "tasks"))
            open(os.path.join(d, "tasks/t1-aaaaaaaa.md"), "w").write("x\n")
            self._git(d, "add", "-A"); self._git(d, "commit", "-qm", "first")
            out = rt.resolve(d, "0" * 40, self._sha(d))
            self.assertEqual(out["task_id"], "t1")



class BddGate(unittest.TestCase):
    # actions-bdd-machine: change_kind=infra 必需集成/验收/回归
    SCEN = [
        {"id": "S1", "kind": "happy", "given": "g", "when": "w",
         "then": "done coverage=100", "red_cards": 0},
        {"id": "S6", "kind": "behavior", "given": "g", "when": "w",
         "then": "visible verdict", "red_cards": 0},
        {"id": "S7", "kind": "lifecycle", "given": "g", "when": "w",
         "then": "removed blocked", "red_cards": 0},
        {"id": "S8", "kind": "presentation", "given": "g", "when": "w",
         "then": "neutral empty", "red_cards": 0},
    ]

    def _ws(self, d, scen=None, trace=None, author="bdd-author"):
        import json as _json
        os.makedirs(os.path.join(d, "scenarios"), exist_ok=True)
        scen = self.SCEN if scen is None else scen
        trace = ({s["id"]: ["test_" + s["id"].lower()] for s in scen}
                 if trace is None else trace)
        doc = {"row_id": "row-1", "author": author,
               "change_kind": "infra", "scenarios": scen, "trace": trace}
        with open(os.path.join(d, "scenarios/row-1.scenarios.json"),
                  "w") as f:
            _json.dump(doc, f)
        return doc

    def _fm(self, scen=None, **over):
        fm = {"task_id": "row-1", "phase": "green",
              "scenario_ref": "scenarios/row-1.scenarios.json",
              "then_hash": rt.then_hash(scen or self.SCEN),
              "change_kind": "infra", "scenario_author": "bdd-author",
              "executor": "pi-executor"}
        fm.update(over)
        return fm

    def test_then_hash_keeper_vector(self):
        scen = [{"id": f"S{i}", "kind": k, "given": "g", "when": "w",
                 "then": f"t{i}"} for i, k in enumerate(
                     ["happy", "boundary", "error", "wiring", "regression",
                      "behavior", "lifecycle", "presentation"], 1)]
        self.assertEqual(
            rt.then_hash(scen),
            "0419091d1a2c267684052b465220a2dd630a5e059b6883d7c152979430bd4048")
        self.assertEqual(
            rt.then_hash([]),
            "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945")

    def test_parse_frontmatter_fields(self):
        fm = rt.parse_frontmatter(
            "---\ntask_id: row-1\nphase: red\n"
            "scenario_ref: scenarios/row-1.scenarios.json\n"
            "then_hash: abc123\nchange_kind: infra\n"
            "scenario_author: a1\nexecutor: e1\n---\nbody\n")
        self.assertEqual(fm["phase"], "red")
        self.assertEqual(fm["scenario_ref"],
                         "scenarios/row-1.scenarios.json")
        self.assertEqual(fm["executor"], "e1")

    def test_legacy_no_ref_no_phase_passes(self):
        with tempfile.TemporaryDirectory() as d:
            v = rt.validate_bdd(d, {"task_id": "canary"})
            self.assertFalse(v["blocked"])
            self.assertEqual(v["scenario_count"], 0)

    def test_valid_full_trace_passes(self):
        with tempfile.TemporaryDirectory() as d:
            self._ws(d)
            v = rt.validate_bdd(d, self._fm())
            self.assertFalse(v["blocked"], v["reason"])
            self.assertEqual(v["scenario_count"], 4)
            self.assertEqual(v["trace_bound"], 4)
            self.assertEqual(v["trace_total"], 4)
            self.assertEqual(v["trace_coverage"], 100.0)

    def test_missing_s6_s7_s8_blocked(self):
        scen = [self.SCEN[0]]
        with tempfile.TemporaryDirectory() as d:
            self._ws(d, scen=scen)
            v = rt.validate_bdd(d, self._fm(scen=scen))
            self.assertTrue(v["blocked"])
            self.assertIn("S6", v["reason"])

    def test_hash_mismatch_and_missing_file_blocked(self):
        with tempfile.TemporaryDirectory() as d:
            self._ws(d)
            v = rt.validate_bdd(d, self._fm(then_hash="0" * 64))
            self.assertTrue(v["blocked"])
            self.assertIn("then_hash", v["reason"])
            v2 = rt.validate_bdd(
                d, self._fm(scenario_ref="scenarios/nope.scenarios.json"))
            self.assertTrue(v2["blocked"])

    def test_red_cards_and_author_eq_executor_blocked(self):
        scen = [dict(s) for s in self.SCEN]
        scen[0]["red_cards"] = 2
        with tempfile.TemporaryDirectory() as d:
            self._ws(d, scen=scen)
            v = rt.validate_bdd(d, self._fm(scen=scen))
            self.assertTrue(v["blocked"])
            self.assertIn("red_cards", v["reason"])
            self._ws(d)
            v2 = rt.validate_bdd(d, self._fm(executor="bdd-author"))
            self.assertTrue(v2["blocked"])
            self.assertIn("author", v2["reason"])

    def test_partial_trace_coverage_and_gaps(self):
        with tempfile.TemporaryDirectory() as d:
            self._ws(d, trace={"S1": ["t1"], "S6": []})
            v = rt.validate_bdd(d, self._fm())
            self.assertFalse(v["blocked"], v["reason"])
            self.assertEqual(v["trace_bound"], 1)
            self.assertEqual(v["trace_coverage"], 25.0)
            self.assertEqual(sorted(v["trace_gaps"]), ["S6", "S7", "S8"])

    def test_phase_without_ref_and_bad_phase_blocked(self):
        with tempfile.TemporaryDirectory() as d:
            v = rt.validate_bdd(d, {"task_id": "x", "phase": "red"})
            self.assertTrue(v["blocked"])
            self._ws(d)
            v2 = rt.validate_bdd(d, self._fm(phase="purple"))
            self.assertTrue(v2["blocked"])

    def test_red_prompt_blind_and_green_gaps(self):
        with tempfile.TemporaryDirectory() as d:
            self._ws(d, trace={"S1": ["t1"]})
            fm = self._fm(phase="red")
            v = rt.validate_bdd(d, fm)
            suffix = rt.bdd_prompt_suffix(fm, v)
            self.assertIn("盲写", suffix)
            fm2 = self._fm(phase="green")
            suffix2 = rt.bdd_prompt_suffix(fm2, v)
            self.assertIn("S6", suffix2)

    def test_examples_expand_trace_units(self):
        scen = [dict(s) for s in self.SCEN]
        scen[0]["examples"] = [{"a": 1}, {"a": 2}, {"a": 3}]
        with tempfile.TemporaryDirectory() as d:
            self._ws(d, scen=scen,
                     trace={"S1": ["t1"], "S6": ["t6"],
                            "S7": ["t7"], "S8": ["t8"]})
            v = rt.validate_bdd(d, self._fm(scen=scen))
            self.assertEqual(v["scenario_count"], 4)
            self.assertEqual(v["trace_total"], 6)
            self.assertEqual(v["trace_bound"], 4)
            self.assertAlmostEqual(v["trace_coverage"], 66.67)
            self.assertIn("S1", v["trace_gaps"])
            self._ws(d, scen=scen,
                     trace={"S1": ["t1a", "t1b", "t1c"], "S6": ["t6"],
                            "S7": ["t7"], "S8": ["t8"]})
            v2 = rt.validate_bdd(d, self._fm(scen=scen))
            self.assertEqual(v2["trace_coverage"], 100.0)
            self.assertEqual(v2["trace_gaps"], [])

if __name__ == "__main__":
    unittest.main()
