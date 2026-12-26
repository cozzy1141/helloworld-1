#!/usr/bin/env python3
"""Fail-first tests for trunk_caller (session terminology, local only).

Frozen expectations:
- train candidate event -> combination-gate shadow judge (reused, single
  truth) -> task-table row + push-queue entry, atomically written.
- deploy event -> canary probe judge (reused) -> same tables.
- Default shadow: applied/ff_executed/pushed always False.
  TRUNK_CALLER_ENABLED / TRUNK_CALLER_REAL default off; REAL on still
  fail-closed (this package never does a real FF/enable).
- UNKNOWN never filled with 0; missing evidence -> SHADOW_HOLD, no eject.
"""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from trunk_caller import (handle_train_candidate, handle_deploy_event,
                          write_results, main)  # noqa: E402

ON = {"TRUNK_CALLER_ENABLED": "1", "TRUNK_CALLER_MODE": "shadow"}
NOW = 1_800_000_000
A, B, C, E, F = "a" * 40, "b" * 40, "c" * 40, "e" * 40, "f" * 40


def gate_input(**kw):
    d = {"mode": "shadow", "repo": "bridge", "base_main_sha": A,
         "candidate_sha": C, "tree_hash": E, "ff_possible": True,
         "candidates": [
             {"change_id": "c1", "session_id": "s-c1", "head_sha": B,
              "tests_pass": True, "smoke_pass": True, "conflicts": False,
              "depends_on": []},
             {"change_id": "c2", "session_id": "s-c2", "head_sha": "d" * 40,
              "tests_pass": True, "smoke_pass": True, "conflicts": False,
              "depends_on": []}],
         "prefix_results": [
             {"prefix_len": 2, "candidate_sha": C, "tree_hash": E,
              "status": "PASS",
              "whole_tree": {"build_pass": True, "vet_pass": True,
                             "tests_pass": True, "smoke_pass": True},
              "evidence": "runner:prefix2",
              "checked_at": "2026-12-25T19:30:00+08:00"}]}
    d.update(kw)
    return d


def train_event(**kw):
    d = {"event_id": "train-20261225-1900-000001", "repo": "bridge",
         "gate_input": gate_input()}
    d.update(kw)
    return d


def sig(v, **extra):
    d = {"value": v, "observed_at": NOW - 10, "source": "test"}
    d.update(extra)
    return d


def deploy_event(**kw):
    d = {"event_id": "deploy-20261225-1900-abc123", "repo": "bridge",
         "deployed_sha": "abc1234", "now": NOW,
         "signals": {
             "healthy": sig(True),
             "true_rows": sig(3, window_minutes=30, denominator_sessions=2),
             "flag_readback": sig({"relay_zstd": "on", "direct_fetch": True}),
             "fatal_count": sig(0, window_covered=True),
             "eth_mib_per_min": sig(0.04, window_minutes=10),
             "broker_bytes_60m": sig(12000, requests_60m=40),
             "frames": sig(128, agents=2)}}
    d.update(kw)
    return d


def assert_shadow(tc, r):
    tc.assertTrue(r["shadow"])
    tc.assertFalse(r["applied"]); tc.assertFalse(r["ff_executed"])
    tc.assertFalse(r["pushed"]); tc.assertFalse(r["enable_executed"])


class Switches(unittest.TestCase):
    def test_disabled_by_default_no_judge_hold(self):
        r = handle_train_candidate(train_event(), env={})
        self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"))
        self.assertIn("caller_disabled", r["reasons"])
        self.assertIsNone(r["candidate_count"])  # UNKNOWN not filled with 0
        assert_shadow(self, r)

    def test_garbage_switch_value_is_off_fail_closed(self):
        r = handle_train_candidate(train_event(),
                                   env={"TRUNK_CALLER_ENABLED": "maybe"})
        self.assertEqual(r["action"], "SHADOW_HOLD")

    def test_real_on_still_fail_closed_no_ff(self):
        r = handle_train_candidate(
            train_event(), env={**ON, "TRUNK_CALLER_REAL": "1"})
        # gate itself is green, preserved nested; top level must not PASS
        self.assertEqual(r["gate"]["verdict"], "PASS")
        self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"))
        self.assertIn("real_mode_not_implemented_fail_closed", r["reasons"])
        self.assertTrue(r["real_requested"]); self.assertFalse(r["real_executed"])
        assert_shadow(self, r)

    def test_real_without_enabled_still_disabled(self):
        r = handle_deploy_event(deploy_event(), env={"TRUNK_CALLER_REAL": "1"})
        self.assertEqual(r["action"], "SHADOW_HOLD")
        assert_shadow(self, r)


class Train(unittest.TestCase):
    def test_green_gate_input_pass_shadow_only(self):
        r = handle_train_candidate(train_event(), env=ON)
        self.assertEqual((r["verdict"], r["action"]),
                         ("PASS", "SHADOW_FF_SUGGESTED"))
        self.assertEqual(r["candidate_count"], 2)
        self.assertEqual(r["ff_suggestion"]["to_sha"], C)
        assert_shadow(self, r)

    def test_missing_evidence_hold_no_eject_no_zero(self):
        ev = train_event(gate_input={"mode": "shadow", "repo": "bridge"})
        r = handle_train_candidate(ev, env=ON)
        self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"))
        self.assertEqual(r["eject"], [])
        self.assertIsNone(r["candidate_count"])
        self.assertIsNone(r["green_prefix_len"])
        assert_shadow(self, r)

    def test_no_input_at_all_hold(self):
        r = handle_train_candidate({"event_id": "train-20261225-1901-xxxxxx"}, env=ON)
        self.assertEqual(r["action"], "SHADOW_HOLD")
        self.assertIn("missing_train_evidence", r["reasons"])

    def test_push_queue_shape_via_shadow_runner(self):
        # Real queue shape: 包名/状态 only, no evidence -> honest HOLD.
        ev = {"event_id": "train-20261225-1903-pq0001", "repo": "bridge",
              "push_queue": {"queue": [{"包名": "c1", "状态": "queued"},
                                       {"包名": "c2", "状态": "queued"},
                                       {"包名": "old", "状态": "merged_S3"}],
                             "main_head": A, "beta_head": B},
              "task_table": {"tasks": [{"id": "r1", "状态": "ready"}],
                             "beta_head": B[:7], "deployed_sha": C[:7]}}
        r = handle_train_candidate(ev, env=ON)
        self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"))
        self.assertEqual(r["candidate_count"], 2)
        self.assertTrue(r["missing_evidence"])
        self.assertEqual(r["eject"], [])
        assert_shadow(self, r)

    def test_push_queue_with_simulated_overlay_green(self):
        ev = {"event_id": "train-20261225-1902-pqgrn1", "repo": "bridge",
              "push_queue": {"queue": [{"包名": "c1", "状态": "queued"}],
                             "main_head": A, "beta_head": B},
              "task_table": {"tasks": [], "beta_head": B[:7]},
              "evidence": {"simulated": True, "repo": "bridge",
                           "ff_possible": True, "candidate_sha": C,
                           "tree_hash": E,
                           "candidates": {"c1": {
                               "session_id": "s-c1", "head_sha": B,
                               "tests_pass": True, "smoke_pass": True,
                               "conflicts": False, "depends_on": []}},
                           "prefix_results": gate_input()["prefix_results"][:0] + [
                               {"prefix_len": 1, "candidate_sha": C,
                                "tree_hash": E, "status": "PASS",
                                "whole_tree": {"build_pass": True,
                                               "vet_pass": True,
                                               "tests_pass": True,
                                               "smoke_pass": True},
                                "evidence": "sim:prefix1",
                                "checked_at": "2026-12-25T19:30:00+08:00"}]}}
        r = handle_train_candidate(ev, env=ON)
        self.assertEqual(r["verdict"], "PASS")
        self.assertTrue(r["simulated_evidence"])
        assert_shadow(self, r)

    def test_red_eject_comes_from_gate(self):
        gi = gate_input()
        gi["candidates"][0]["tests_pass"] = False
        gi["prefix_results"][0]["status"] = "FAIL"
        gi["prefix_results"][0]["whole_tree"]["tests_pass"] = False
        r = handle_train_candidate(train_event(gate_input=gi), env=ON)
        self.assertEqual((r["verdict"], r["action"]), ("FAIL", "SHADOW_EJECT"))
        self.assertEqual(r["eject"][0]["session_id"], "s-c1")
        assert_shadow(self, r)


class Deploy(unittest.TestCase):
    def test_all_green_canary_pass_but_no_enable_executed(self):
        r = handle_deploy_event(deploy_event(), env=ON)
        self.assertEqual(r["verdict"], "PASS")
        self.assertTrue(r["canary"]["enable_allowed"])
        self.assertEqual(r["canary"]["evidence_layers_passing"],
                         ["L1", "L2", "L3"])
        assert_shadow(self, r)

    def test_missing_signals_unknown_values_none(self):
        r = handle_deploy_event({"event_id": "deploy-20261225-1904-xxxxxx", "deployed_sha": "abc"},
                                env=ON)
        self.assertEqual((r["verdict"], r["action"]), ("UNKNOWN", "SHADOW_HOLD"))
        assert_shadow(self, r)

    def test_partial_signals_unknown_not_zero(self):
        ev = deploy_event()
        del ev["signals"]["true_rows"]
        r = handle_deploy_event(ev, env=ON)
        self.assertEqual(r["verdict"], "UNKNOWN")
        chk = r["canary"]["health"]["checks"]["true_rows"]
        self.assertIsNone(chk["value"])
        self.assertFalse(r["canary"]["enable_allowed"])

    def test_health_fail_is_fail(self):
        ev = deploy_event(); ev["signals"]["healthy"] = sig(False)
        r = handle_deploy_event(ev, env=ON)
        self.assertEqual(r["verdict"], "FAIL")
        assert_shadow(self, r)

    def test_canary_config_collect_path_unwired_unknown(self):
        ev = {"event_id": "deploy-20261225-1905-cfg001", "deployed_sha": "abc1234",
              "canary_config": {"expected_flags": {"relay_zstd": "on"},
                                "sources": {}}}
        r = handle_deploy_event(ev, env=ON)
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertFalse(r["canary"]["enable_allowed"])


class WriteTables(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.tt = os.path.join(self.dir, "task-table.json")
        self.pq = os.path.join(self.dir, "push-queue.json")

    def test_write_creates_aligned_rows(self):
        r = handle_train_candidate(train_event(), env=ON)
        write_results(r, self.tt, self.pq)
        tt = json.load(open(self.tt)); pq = json.load(open(self.pq))
        row = tt["tasks"][0]
        for k in ("id", "任务", "状态", "owner", "截止", "句柄", "验收句柄", "下一步", "锁"):
            self.assertIn(k, row)
        self.assertEqual(row["状态"], "blocked")  # shadow never dispatchable (ready=keeper派发)
        self.assertFalse(row["applied"]); self.assertFalse(row["pushed"])
        entry = pq["queue"][0]
        for k in ("包名", "状态", "repo", "commit", "branch", "session_id",
                  "sha256", "tgz", "入队时刻", "原因"):
            self.assertIn(k, entry)
        self.assertEqual(entry["状态"], "shadow_pass")  # never "queued"
        self.assertFalse(entry["pushed"]); self.assertFalse(entry["ff_executed"])
        self.assertEqual(entry["commit"], C)

    def test_upsert_idempotent_and_preserves_others(self):
        json.dump({"tasks": [{"id": "keep", "状态": "running"}],
                   "beta_head": "29745dc"}, open(self.tt, "w"))
        json.dump({"queue": [{"包名": "keep-pkg", "状态": "queued"}],
                   "main_head": A}, open(self.pq, "w"))
        r = handle_train_candidate(train_event(), env=ON)
        write_results(r, self.tt, self.pq)
        write_results(r, self.tt, self.pq)  # rerun: replace, not duplicate
        tt = json.load(open(self.tt)); pq = json.load(open(self.pq))
        self.assertEqual(tt["beta_head"], "29745dc")
        self.assertEqual(pq["main_head"], A)
        self.assertEqual([t["id"] for t in tt["tasks"]].count(r["task_row"]["id"]), 1)
        self.assertEqual(len(tt["tasks"]), 2); self.assertEqual(len(pq["queue"]), 2)
        self.assertEqual([f for f in os.listdir(self.dir)
                          if f.endswith(".tmp")], [])

    def test_hold_row_blocked_unknown_not_zero(self):
        r = handle_train_candidate({"event_id": "train-20261225-1906-hold01"}, env=ON)
        write_results(r, self.tt, self.pq)
        row = json.load(open(self.tt))["tasks"][0]
        entry = json.load(open(self.pq))["queue"][0]
        self.assertEqual(row["状态"], "blocked")
        self.assertEqual(entry["状态"], "shadow_hold")
        self.assertIsNone(entry["commit"])  # missing sha stays null, not 0/""
        self.assertIsNone(row["candidate_count"])

    def test_malformed_existing_table_not_overwritten(self):
        Path(self.tt).write_text("{broken")
        r = handle_train_candidate(train_event(), env=ON)
        with self.assertRaises(Exception):
            write_results(r, self.tt, self.pq)
        self.assertEqual(Path(self.tt).read_text(), "{broken")

    def test_deploy_write(self):
        r = handle_deploy_event(deploy_event(), env=ON)
        write_results(r, self.tt, self.pq)
        entry = json.load(open(self.pq))["queue"][0]
        self.assertEqual(entry["commit"], "abc1234")
        self.assertEqual(entry["状态"], "shadow_pass")


class CLI(unittest.TestCase):
    def _run(self, args, env):
        e = {**os.environ, **env}
        return subprocess.run([sys.executable, str(HERE / "trunk_caller.py")] + args,
                              capture_output=True, text=True, env=e)

    def test_cli_train_then_deploy_smoke(self):
        with tempfile.TemporaryDirectory() as d:
            ev, tt, pq = (os.path.join(d, n) for n in
                          ("ev.json", "task-table.json", "push-queue.json"))
            json.dump(train_event(), open(ev, "w"))
            p = self._run(["train", "--event", ev, "--task-table-out", tt,
                           "--push-queue-out", pq], ON)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertEqual(json.loads(p.stdout)["verdict"], "PASS")
            self.assertTrue(os.path.exists(tt) and os.path.exists(pq))
            json.dump(deploy_event(), open(ev, "w"))
            p = self._run(["deploy", "--event", ev, "--task-table-out", tt,
                           "--push-queue-out", pq], ON)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertEqual(len(json.load(open(tt))["tasks"]), 2)

    def test_cli_disabled_exit3_no_write(self):
        with tempfile.TemporaryDirectory() as d:
            ev, tt = os.path.join(d, "ev.json"), os.path.join(d, "tt.json")
            json.dump(train_event(), open(ev, "w"))
            p = self._run(["train", "--event", ev, "--task-table-out", tt],
                          {"TRUNK_CALLER_ENABLED": "", "TRUNK_CALLER_REAL": ""})
            self.assertEqual(p.returncode, 3)
            self.assertFalse(os.path.exists(tt))


if __name__ == "__main__":
    unittest.main()
