#!/usr/bin/env python3
"""Tests for sub-route B: desired分账 + shared create budget/backoff
+ rotation_controller tick adapter.  Pure stdlib unittest.

Frozen expectations include the 12 fixtures-acceptance variants from
colab-build-queue-20261225 (explicit-desired mode) run through the
adapter unchanged.
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ACCEPT = HERE / "fixtures-acceptance"  # C6: fixtures 随 payload 落树
sys.path.insert(0, str(HERE.parents[1]))  # payload root, package imports

from harness.build_rotation.create_budget import SharedCreateBudget  # noqa: E402
from harness.build_rotation.desired import derive_desired  # noqa: E402
from harness.build_rotation.rotation_adapter import RotationTickAdapter  # noqa: E402

NOW = 1_800_000_000.0


def adapter(controller=None, budget=None, **kw):
    if budget is None:
        budget = SharedCreateBudget(max_creates_per_window=None,
                                    clock=lambda: NOW)
    return RotationTickAdapter(controller=controller, budget=budget,
                               clock=lambda: NOW, **kw)


def snap(**over):
    base = {"min_session": 2, "leases": [], "queue": [], "demand": []}
    base.update(over)
    return base


def demand(kind, state, n, start=0):
    return [{"id": "%s-%s-%d" % (kind, state, i), "kind": kind,
             "state": state} for i in range(start, start + n)]


def actions_by_account(plan):
    return {a["account"]: (a["action"], a["count"]) for a in plan["actions"]}


class DesiredTests(unittest.TestCase):
    def test_min_session_floor_when_queue_empty(self):
        out = derive_desired(snap())
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["accounts"]["session"]["desired"], 2)
        self.assertEqual(out["accounts"]["build"]["desired"], 0)

    def test_queue_derived_raises_session_above_floor(self):
        # desired_session = max(min_session=2, busy1+depth3=4) = 4
        out = derive_desired(snap(demand=demand("session", "queued", 3)
                                  + demand("session", "running", 1, 10)))
        acct = out["accounts"]["session"]
        self.assertEqual((acct["depth"], acct["busy"],
                          acct["queue_derived"], acct["desired"]),
                         (3, 1, 4, 4))

    def test_build_desired_queue_derived_only(self):
        out = derive_desired(snap(demand=demand("build", "queued", 5)
                                  + demand("build", "claiming", 2, 10)))
        self.assertEqual(out["accounts"]["build"]["desired"], 7)
        self.assertEqual(out["accounts"]["session"]["desired"], 2)

    def test_drain_when_depth_zero(self):
        # depth=0: desired = busy (finish running work, pull nothing new)
        out = derive_desired(snap(demand=demand("build", "running", 2)))
        self.assertEqual(out["accounts"]["build"]["desired"], 2)

    def test_terminal_demand_ignored(self):
        out = derive_desired(snap(demand=demand("build", "failed", 3)
                                  + demand("build", "succeeded", 1, 10)))
        self.assertEqual(out["accounts"]["build"]["desired"], 0)

    def test_explicit_desired_is_floor_not_ceiling(self):
        out = derive_desired(snap(desired_build=1,
                                  demand=demand("build", "queued", 3)))
        self.assertEqual(out["accounts"]["build"]["desired"], 3)
        out = derive_desired(snap(desired_build=5, demand=[]))
        self.assertEqual(out["accounts"]["build"]["desired"], 5)

    def test_missing_min_session_unknown_not_zero(self):
        s = snap()
        del s["min_session"]
        out = derive_desired(s)
        self.assertIsNone(out["accounts"]["session"]["desired"])
        # queue-derived 0 remains a safe lower bound; exact is UNKNOWN
        self.assertEqual(out["accounts"]["session"]["desired_lower_bound"], 0)
        self.assertEqual(out["status"], "partial_unknown")
        self.assertIn("min_session", out["unknown_fields"])
        self.assertEqual(out["accounts"]["build"]["desired"], 0)

    def test_missing_demand_floor_is_safe_lower_bound(self):
        s = snap()
        del s["demand"]
        out = derive_desired(s)
        acct = out["accounts"]["session"]
        self.assertIsNone(acct["desired"])            # exact unknown
        self.assertEqual(acct["desired_lower_bound"], 2)  # floor known
        self.assertIsNone(out["accounts"]["build"]["desired_lower_bound"])
        self.assertEqual(out["status"], "partial_unknown")

    def test_bad_demand_kind_freezes_derived_not_floor(self):
        out = derive_desired(snap(demand=[{"id": "x", "kind": "worker",
                                           "state": "queued"}]))
        self.assertEqual(out["accounts"]["session"]["desired_lower_bound"], 2)
        self.assertIsNone(out["accounts"]["build"]["desired_lower_bound"])

    def test_explicit_cap_only_when_configured(self):
        out = derive_desired(snap(demand=demand("build", "queued", 9)),
                             max_leases={"build": 4})
        self.assertEqual(out["accounts"]["build"]["desired"], 4)
        self.assertTrue(out["accounts"]["build"]["capped"])
        out = derive_desired(snap(demand=demand("build", "queued", 9)))
        self.assertEqual(out["accounts"]["build"]["desired"], 9)


class BudgetTests(unittest.TestCase):
    def budget(self, **kw):
        kw.setdefault("clock", lambda: NOW)
        return SharedCreateBudget(**kw)

    def test_shared_pool_session_first_per_kind_ledger(self):
        b = self.budget(max_creates_per_window=3, window_s=600)
        alloc = b.allocate({"build": 2, "session": 2}, now=NOW)
        self.assertEqual(alloc["session"]["granted"], 2)
        self.assertEqual(alloc["build"],
                         {"granted": 1, "deferred": 1,
                          "retry_after_s": 600, "blocked_by": "budget"})
        ledger = b.ledger(NOW)
        self.assertEqual(ledger["used_in_window"], 3)
        self.assertEqual(ledger["remaining_in_window"], 0)
        self.assertEqual(ledger["by_kind"]["build"]["in_window"], 1)
        self.assertEqual(ledger["by_kind"]["session"]["in_window"], 2)
        self.assertEqual(ledger["by_kind"]["build"]["deferred"], 1)

    def test_window_slides(self):
        b = self.budget(max_creates_per_window=1, window_s=600)
        b.allocate({"session": 1}, now=NOW)
        self.assertEqual(b.allocate({"session": 1}, now=NOW + 599)
                         ["session"]["granted"], 0)
        self.assertEqual(b.allocate({"session": 1}, now=NOW + 600)
                         ["session"]["granted"], 1)

    def test_dry_run_reserves_nothing(self):
        b = self.budget(max_creates_per_window=1)
        alloc = b.allocate({"build": 5}, now=NOW, reserve=False)
        self.assertEqual(alloc["build"]["granted"], 1)
        self.assertEqual(b.ledger(NOW)["used_in_window"], 0)
        self.assertEqual(b.ledger(NOW)["by_kind"]["build"]["deferred"], 0)

    def test_backoff_exponential_per_kind(self):
        b = self.budget(max_creates_per_window=None)
        self.assertEqual(b.record_result("build", False, "E1", NOW)
                         ["backoff_s"], 30)
        alloc = b.allocate({"build": 1, "session": 1}, now=NOW + 10)
        self.assertEqual(alloc["build"]["blocked_by"], "backoff")
        self.assertEqual(alloc["build"]["retry_after_s"], 20)
        self.assertEqual(alloc["session"]["granted"], 1)  # not starved
        self.assertEqual(b.record_result("build", False, "E1", NOW + 30)
                         ["backoff_s"], 60)
        self.assertEqual(b.record_result("build", True, now=NOW + 90)
                         ["backoff_s"], 0)
        self.assertEqual(b.allocate({"build": 1}, now=NOW + 90)
                         ["build"]["granted"], 1)

    def test_backoff_cap_and_missing_error_code_flagged(self):
        b = self.budget(max_creates_per_window=None, backoff_cap_s=90)
        waits = [b.record_result("session", False, now=NOW)["backoff_s"]
                 for _ in range(4)]
        self.assertEqual(waits, [30, 60, 90, 90])
        out = b.record_result("session", False, now=NOW)
        self.assertTrue(out["error_code_missing"])

    def test_shared_backoff_scope_blocks_both(self):
        b = self.budget(max_creates_per_window=None, backoff_scope="shared")
        b.record_result("build", False, "E1", NOW)
        alloc = b.allocate({"session": 1}, now=NOW + 1)
        self.assertEqual(alloc["session"]["blocked_by"], "backoff")

    def test_state_roundtrip_prunes_expired(self):
        b = self.budget(max_creates_per_window=2, window_s=600)
        b.allocate({"build": 1, "session": 1}, now=NOW)
        b.record_result("build", False, "E1", NOW)
        state = json.loads(json.dumps(b.export_state()))
        b2 = self.budget(max_creates_per_window=2, window_s=600)
        b2.import_state(state, now=NOW + 601)
        self.assertEqual(b2.ledger(NOW + 601)["used_in_window"], 0)
        self.assertEqual(b2.ledger(NOW + 601)["by_kind"]["build"]
                         ["attempts"], 1)  # lifetime ledger kept
        with self.assertRaises(ValueError):
            b2.import_state({"version": 9})


class AdapterTests(unittest.TestCase):
    def test_dual_gap_ensure_both(self):
        plan = adapter().tick(snap(demand=demand("build", "queued", 3)),
                              now=NOW)
        self.assertEqual(plan["decision"], "ACT")
        self.assertEqual(actions_by_account(plan),
                         {"build": ("ensure_build", 3),
                          "session": ("ensure_session", 2)})

    def test_no_cross_offset(self):
        leases = [{"id": "b%d" % i, "role": "build", "state": "active"}
                  for i in range(5)]
        plan = adapter().tick(snap(leases=leases), now=NOW)
        self.assertEqual(actions_by_account(plan)["build"], ("hold", 0))
        self.assertEqual(actions_by_account(plan)["session"],
                         ("ensure_session", 2))

    def test_failed_draining_lost_not_committed(self):
        leases = [{"id": "s1", "role": "session", "state": "active"},
                  {"id": "s2", "role": "session", "state": "draining"},
                  {"id": "s3", "role": "session", "state": "failed"},
                  {"id": "s4", "role": "session", "state": "lost"}]
        plan = adapter().tick(snap(leases=leases), now=NOW)
        self.assertEqual(actions_by_account(plan)["session"],
                         ("ensure_session", 1))

    def test_create_queue_is_coverage_not_demand(self):
        plan = adapter().tick(snap(queue=[{"id": "q1", "kind": "session"},
                                          {"id": "q2", "kind": "session"}]),
                              now=NOW)
        self.assertEqual(actions_by_account(plan)["session"], ("hold", 0))
        self.assertEqual(plan["accounts"]["session"]["create_queued"], 2)

    def test_budget_defers_build_after_session(self):
        budget = SharedCreateBudget(max_creates_per_window=3,
                                    clock=lambda: NOW)
        plan = adapter(budget=budget).tick(
            snap(demand=demand("build", "queued", 4)), now=NOW)
        self.assertEqual(actions_by_account(plan)["session"],
                         ("ensure_session", 2))
        self.assertEqual(actions_by_account(plan)["build"],
                         ("ensure_build", 1))
        self.assertEqual(plan["deferred"],
                         [{"account": "build", "count": 3,
                           "blocked_by": "budget", "retry_after_s": 600}])

    def test_backoff_wait_action(self):
        a = adapter()
        a.record_result("session", False, error_code="E1", now=NOW)
        plan = a.tick(snap(), now=NOW + 5)
        session = [x for x in plan["actions"]
                   if x["account"] == "session"][0]
        self.assertEqual(session["action"], "wait")
        self.assertEqual(session["retry_after_s"], 25)
        self.assertEqual(plan["deferred"][0]["blocked_by"], "backoff")

    def test_unknown_leases_freeze_both_null_counts(self):
        s = snap()
        del s["leases"]
        plan = adapter().tick(s, now=NOW)
        self.assertEqual(plan["status"], "unknown")
        self.assertEqual(plan["decision"], "UNKNOWN")
        for acct in plan["accounts"].values():
            self.assertIsNone(acct["committed"])
            self.assertIsNone(acct["deficit"])

    def test_partial_unknown_floor_still_ensures(self):
        s = snap()
        del s["demand"]  # queue-derived unknown, min_session floor known
        plan = adapter().tick(s, now=NOW)
        self.assertEqual(plan["status"], "partial_unknown")
        self.assertEqual(actions_by_account(plan)["session"],
                         ("ensure_session", 2))
        self.assertEqual(actions_by_account(plan)["build"], ("hold", 0))

    def test_cross_role_duplicate_id_freezes_both(self):
        leases = [{"id": "x", "role": "build", "state": "active"},
                  {"id": "x", "role": "session", "state": "active"}]
        plan = adapter().tick(snap(leases=leases), now=NOW)
        self.assertEqual(plan["decision"], "UNKNOWN")
        self.assertTrue(all(a["frozen"] for a in plan["accounts"].values()))

    def test_dispatch_materializes_pending_no_duplicate_next_tick(self):
        calls = []

        class Controller:
            def ensure(self, kind, count):
                calls.append((kind, count))
                return {"accepted": count, "success": True}

        a = adapter(controller=Controller())
        plan1 = a.tick(snap(), now=NOW)
        self.assertEqual(calls, [("session", 2)])
        self.assertEqual(len(plan1["pending"]), 2)
        plan2 = a.tick(snap(), now=NOW + 30)  # leases not yet visible
        self.assertEqual(actions_by_account(plan2)["session"], ("hold", 0))
        self.assertEqual(calls, [("session", 2)])  # no duplicate ensure

    def test_dispatch_named_methods_and_failure_backoff(self):
        class Controller:
            def ensure_session(self, count):
                raise RuntimeError("provider down")

        a = adapter(controller=Controller())
        plan = a.tick(snap(), now=NOW)
        self.assertEqual(plan["dispatch"][0]["accepted"], 0)
        self.assertEqual(plan["budget"]["by_kind"]["session"]
                         ["fail_streak"], 1)
        plan2 = a.tick(snap(), now=NOW + 1)
        session = [x for x in plan2["actions"]
                   if x["account"] == "session"][0]
        self.assertEqual(session["action"], "wait")

    def test_failed_result_drops_pending(self):
        a = adapter()
        a.confirm_ensure("build", 2, now=NOW)
        out = a.record_result("build", False, error_code="E9", now=NOW)
        self.assertEqual(out["pending_dropped"], "pending-build-1")
        self.assertEqual(len(a.export_state()["pending"]), 1)

    def test_pending_expires(self):
        a = adapter(pending_ttl_s=60)
        a.confirm_ensure("session", 2, now=NOW)
        plan = a.tick(snap(), now=NOW + 61)
        self.assertEqual(actions_by_account(plan)["session"],
                         ("ensure_session", 2))
        self.assertTrue(any("pending_expired" in r
                            for r in plan["reasons"]))

    def test_state_roundtrip(self):
        budget = SharedCreateBudget(max_creates_per_window=6,
                                    clock=lambda: NOW)
        a = adapter(budget=budget)
        a.tick(snap(demand=demand("build", "queued", 1)), now=NOW)
        a.confirm_ensure("session", 2, now=NOW)
        state = json.loads(json.dumps(a.export_state()))
        b = adapter(budget=SharedCreateBudget(max_creates_per_window=6,
                                              clock=lambda: NOW))
        b.import_state(state, now=NOW)
        plan = b.tick(snap(), now=NOW + 10)
        self.assertEqual(actions_by_account(plan)["session"], ("hold", 0))
        self.assertEqual(plan["budget"]["used_in_window"], 3)


class AcceptanceFixtureTests(unittest.TestCase):
    """fixtures-acceptance 01-12, explicit-desired mode, Then frozen."""

    def test_all_twelve(self):
        dirs = sorted(p for p in ACCEPT.iterdir() if p.is_dir())
        self.assertEqual(len(dirs), 12)
        for d in dirs:
            with self.subTest(fixture=d.name):
                inp = json.loads((d / "input.json").read_text())
                exp = json.loads((d / "expected.json").read_text())
                plan = adapter().tick(inp, now=NOW)
                ensures = [(a["action"], a["count"]) for a in plan["actions"]
                           if a["action"].startswith("ensure_")]
                exp_ensures = [(a["type"], a["count"]) for a in exp["actions"]
                               if a["type"].startswith("ensure_")]
                self.assertEqual(sorted(ensures), sorted(exp_ensures), plan)
                self.assertEqual(plan["decision"], exp["verdict"], plan)


class CliTests(unittest.TestCase):
    def run_cli(self, args, stdin_text=None):
        return subprocess.run(
            [sys.executable, str(HERE / "rotation_adapter.py"), *args],
            input=stdin_text, capture_output=True, text=True, timeout=30)

    def test_cli_plan_and_state_persistence(self):
        with tempfile.TemporaryDirectory() as td:
            snap_path = Path(td) / "snap.json"
            state_path = Path(td) / "state.json"
            snap_path.write_text(json.dumps(snap()))
            proc = self.run_cli([str(snap_path), "--state", str(state_path),
                                 "--now-ts", str(NOW),
                                 "--max-creates-per-window", "2"])
            self.assertEqual(proc.returncode, 0, proc.stderr)
            plan = json.loads(proc.stdout)
            self.assertEqual(actions_by_account(plan)["session"],
                             ("ensure_session", 2))
            # Second tick: budget exhausted in window -> wait, not ensure.
            proc2 = self.run_cli([str(snap_path), "--state", str(state_path),
                                  "--now-ts", str(NOW + 10),
                                  "--max-creates-per-window", "2"])
            plan2 = json.loads(proc2.stdout)
            session = [x for x in plan2["actions"]
                       if x["account"] == "session"][0]
            self.assertEqual(session["action"], "wait")

    def test_cli_dry_run_writes_no_state(self):
        with tempfile.TemporaryDirectory() as td:
            state_path = Path(td) / "state.json"
            proc = self.run_cli(["-", "--state", str(state_path),
                                 "--dry-run", "--now-ts", str(NOW)],
                                stdin_text=json.dumps(snap()))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertFalse(state_path.exists())

    def test_cli_unknown_exit_2_json(self):
        proc = self.run_cli(["-", "--now-ts", str(NOW)],
                            stdin_text=json.dumps({"leases": []}))
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["decision"], "UNKNOWN")


if __name__ == "__main__":
    unittest.main(verbosity=2)
