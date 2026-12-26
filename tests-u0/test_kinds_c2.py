#!/usr/bin/env python3
"""C2 kind naming tests: canonical session/build, serving entry alias.

Runs against the patched payload tree (default: ./patched/payload
next to this file; override with C2_PAYLOAD=/path/to/payload, e.g.
after c2.patch is applied to the merge package).  Pure stdlib.

Covers 02-c2.md test list 1-9: canonical main path, six entry-alias
equivalences, conflict-does-not-guess, internal fail-closed,
post-normalization dedup, old-state migration, LeaseKind lock,
serving grep gate, semantic regression.
"""
import json
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
PAYLOAD = Path(os.environ.get("C2_PAYLOAD", HERE.parent))
sys.path.insert(0, str(PAYLOAD))

from harness.kinds import (ALLOCATION_ORDER, KINDS,  # noqa: E402
                           LEGACY_KIND_ALIASES, normalize_kind,
                           normalize_kind_map, normalize_snapshot_keys,
                           require_canonical_kind, snapshot_pins_desired)
from harness.build_bootstrap import WiringError  # noqa: E402
from harness.build_lease import LeaseKind  # noqa: E402
from harness.build_rotation.create_budget import SharedCreateBudget  # noqa: E402
from harness.build_rotation.desired import derive_desired  # noqa: E402
from harness.build_rotation.rotation_adapter import RotationTickAdapter  # noqa: E402
from harness.build_wiring import BootstrapRouter, count_by_kind  # noqa: E402

NOW = 1_800_000_000.0
ALIAS = "alias_mapped:serving->session"


def snap(**over):
    base = {"min_session": 2, "leases": [], "queue": [], "demand": []}
    base.update(over)
    return base


def adapter(**kw):
    kw.setdefault("budget", SharedCreateBudget(
        max_creates_per_window=None, clock=lambda: NOW))
    kw.setdefault("clock", lambda: NOW)
    return RotationTickAdapter(**kw)


def actions(plan):
    return {a["account"]: (a["action"], a["count"]) for a in plan["actions"]}


def strip_reasons(out):
    out = dict(out)
    out.pop("reasons", None)
    return out


class KindsUnitTests(unittest.TestCase):
    def test_canonical_tables(self):
        self.assertEqual(KINDS, ("build", "session"))  # report order
        self.assertEqual(ALLOCATION_ORDER, ("session", "build"))
        self.assertEqual(sorted(ALLOCATION_ORDER), sorted(KINDS))
        self.assertEqual(LEGACY_KIND_ALIASES, {"serving": "session"})

    def test_normalize_kind(self):
        reasons = []
        self.assertEqual(normalize_kind("session", reasons), "session")
        self.assertEqual(normalize_kind("build", reasons), "build")
        self.assertEqual(reasons, [])
        self.assertEqual(normalize_kind("serving", reasons), "session")
        self.assertEqual(reasons, [ALIAS])
        for bad in ("gpu", "", None, 3, ["session"], {"k": 1}):
            self.assertIsNone(normalize_kind(bad), bad)

    def test_require_canonical_fail_closed(self):
        self.assertEqual(require_canonical_kind("session"), "session")
        for bad in ("serving", "gpu", None):
            with self.assertRaises(ValueError):
                require_canonical_kind(bad)

    def test_normalize_snapshot_keys(self):
        reasons = []
        out, conflicts = normalize_snapshot_keys(
            {"min_serving": 2, "desired_session": 3,
             "desired_serving": 3, "leases": []}, reasons)
        self.assertEqual(out, {"min_session": 2, "desired_session": 3,
                               "leases": []})
        self.assertEqual(conflicts, [])
        self.assertIn("alias_mapped:min_serving->min_session", reasons)
        self.assertIn("alias_mapped:desired_serving->desired_session",
                      reasons)
        out, conflicts = normalize_snapshot_keys(
            {"min_session": 2, "min_serving": 3})
        self.assertEqual(conflicts, ["min_session"])
        self.assertNotIn("min_session", out)
        self.assertNotIn("min_serving", out)

    def test_normalize_kind_map(self):
        reasons = []
        out, conflicts, unknown = normalize_kind_map(
            {"serving": 5, "build": 1}, reasons)
        self.assertEqual(out, {"session": 5, "build": 1})
        self.assertEqual((conflicts, unknown), (set(), []))
        self.assertEqual(reasons, [ALIAS])
        out, conflicts, unknown = normalize_kind_map(
            {"session": 5, "serving": 5})
        self.assertEqual(out, {"session": 5})
        self.assertEqual(conflicts, set())
        for m in ({"session": 5, "serving": 6},
                  {"serving": 6, "session": 5},
                  {"session": 5, "serving": "5"}):
            reasons = []
            out, conflicts, _ = normalize_kind_map(m, reasons)
            self.assertEqual(out, {}, m)
            self.assertEqual(conflicts, {"session"}, m)
            self.assertNotIn(ALIAS, reasons, m)
            self.assertIn("alias_conflict:serving->session", reasons, m)
        _, _, unknown = normalize_kind_map({"gpu": 1})
        self.assertEqual(unknown, ["gpu"])

    def test_snapshot_pins_desired(self):
        self.assertTrue(snapshot_pins_desired(
            {"desired_build": 1, "desired_session": 2}))
        self.assertTrue(snapshot_pins_desired(
            {"desired_build": 1, "desired_serving": 2}))
        self.assertFalse(snapshot_pins_desired({"desired_build": 1}))
        self.assertFalse(snapshot_pins_desired({"desired_session": 2}))


class CanonicalMainPathTests(unittest.TestCase):
    def test_empty_queue_session_floor(self):
        plan = adapter().tick(snap(), now=NOW)
        self.assertEqual(set(plan["accounts"]), {"session", "build"})
        self.assertEqual(plan["accounts"]["session"]["desired"], 2)
        self.assertEqual(actions(plan)["session"], ("ensure_session", 2))
        self.assertNotIn("serving", json.dumps(plan))

    def test_dual_gap_fixture_canonical(self):
        fixture = PAYLOAD / "harness/build_rotation/fixtures/dual-gap.json"
        data = json.loads(fixture.read_text())
        self.assertNotIn("serving", fixture.read_text())
        plan = adapter().tick(data, now=NOW)
        self.assertEqual(actions(plan), {
            "build": ("ensure_build", 2),
            "session": ("ensure_session", 2)})


class EntryAliasEquivalenceTests(unittest.TestCase):
    """Each legacy spelling alone == canonical input, field for
    field, with the alias_mapped trace present."""

    def assert_alias_equal(self, canonical_out, alias_out, trace):
        self.assertEqual(strip_reasons(canonical_out),
                         strip_reasons(alias_out))
        self.assertIn(trace, alias_out["reasons"])
        self.assertNotIn(trace, canonical_out["reasons"])

    def test_min_serving(self):
        canon = derive_desired(snap())
        alias_snap = snap()
        del alias_snap["min_session"]
        alias_snap["min_serving"] = 2
        self.assert_alias_equal(
            canon, derive_desired(alias_snap),
            "alias_mapped:min_serving->min_session")

    def test_desired_serving(self):
        canon = derive_desired(snap(desired_session=3))
        self.assert_alias_equal(
            canon, derive_desired(snap(desired_serving=3)),
            "alias_mapped:desired_serving->desired_session")

    def test_lease_role_serving(self):
        lease = {"id": "s1", "role": "session", "state": "active"}
        canon = adapter().tick(snap(leases=[lease]), now=NOW)
        alias = adapter().tick(
            snap(leases=[dict(lease, role="serving")]), now=NOW)
        self.assert_alias_equal(canon, alias, ALIAS)
        self.assertEqual(actions(alias)["session"], ("ensure_session", 1))

    def test_demand_kind_serving(self):
        entry = {"id": "d1", "kind": "session", "state": "queued"}
        canon = derive_desired(snap(demand=[entry]))
        alias = derive_desired(snap(demand=[dict(entry, kind="serving")]))
        self.assert_alias_equal(canon, alias, ALIAS)

    def test_queue_kind_serving(self):
        entry = {"id": "q1", "kind": "session"}
        canon = adapter().tick(snap(queue=[entry]), now=NOW)
        alias = adapter().tick(
            snap(queue=[dict(entry, kind="serving")]), now=NOW)
        self.assert_alias_equal(canon, alias, ALIAS)
        self.assertEqual(alias["accounts"]["session"]["create_queued"], 1)

    def test_max_leases_serving_key(self):
        canon = derive_desired(snap(), max_leases={"session": 1})
        alias = derive_desired(snap(), max_leases={"serving": 1})
        self.assert_alias_equal(canon, alias, ALIAS)
        self.assertEqual(alias["accounts"]["session"]["desired"], 1)

    def test_equal_spellings_deduplicate(self):
        out = derive_desired(snap(min_serving=2, desired_session=3,
                                  desired_serving=3))
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["accounts"]["session"]["desired"], 3)


class ConflictTests(unittest.TestCase):
    def test_min_conflict_unknown_build_unaffected(self):
        out = derive_desired(snap(min_serving=3,
                                  demand=[{"id": "b1", "kind": "build",
                                           "state": "queued"}]))
        self.assertIsNone(out["accounts"]["session"]["floor"])
        self.assertIsNone(out["accounts"]["session"]["desired"])
        self.assertIn("min_session", out["unknown_fields"])
        self.assertEqual(out["accounts"]["build"]["desired"], 1)

    def test_desired_conflict(self):
        out = derive_desired(snap(desired_session=3, desired_serving=4))
        self.assertIn("desired_session", out["unknown_fields"])
        self.assertNotIn("desired_serving", out["unknown_fields"])

    def test_max_leases_conflict(self):
        out = derive_desired(snap(), max_leases={"session": 1,
                                                 "serving": 2})
        self.assertIn("max_leases.session", out["unknown_fields"])

    def test_invalid_type_poisons_despite_valid_spelling(self):
        out = derive_desired(snap(min_serving="2"))
        self.assertIn("min_session", out["unknown_fields"])
        self.assertIsNone(out["accounts"]["session"]["desired"])
        out = derive_desired(snap(desired_session=3, desired_serving="3"))
        self.assertIn("desired_session", out["unknown_fields"])


class InternalFailClosedTests(unittest.TestCase):
    def test_allocate_unknown_key_raises_not_swallowed(self):
        budget = SharedCreateBudget(clock=lambda: NOW)
        with self.assertRaises(ValueError):
            budget.allocate({"serving": 1}, now=NOW)
        with self.assertRaises(ValueError):
            budget.allocate({"session": 1, "gpu": 1}, now=NOW)

    def test_budget_internal_apis_raise(self):
        budget = SharedCreateBudget(clock=lambda: NOW)
        with self.assertRaises(ValueError):
            budget.record_result("serving", True, now=NOW)
        with self.assertRaises(ValueError):
            budget.backoff_remaining_s("serving", now=NOW)

    def test_adapter_internal_apis_raise(self):
        a = adapter()
        with self.assertRaises(ValueError):
            a.confirm_ensure("serving", 1, now=NOW)
        with self.assertRaises(ValueError):
            a.record_result("serving", True, now=NOW)
        made = a.confirm_ensure("session", 1, now=NOW)
        self.assertEqual(made[0]["id"], "pending-session-1")
        self.assertEqual(made[0]["role"], "session")

    def test_bootstrap_router_serving_raises(self):
        router = BootstrapRouter(session_renderer=lambda spec: "cell")
        self.assertEqual(router.render("session", {}), "cell")
        with self.assertRaises(WiringError):
            router.render("serving", {})

    def test_count_by_kind_tag_entry(self):
        counts = count_by_kind([{"kind": "serving"}, {"kind": "build"},
                                {}, {"kind": "session"}])
        self.assertEqual(counts, {"session": 3, "build": 1})
        with self.assertRaises(WiringError):
            count_by_kind([{"kind": "gpu"}])


class DedupAfterNormalizeTests(unittest.TestCase):
    def test_same_id_session_plus_serving_freezes_session_only(self):
        leases = [{"id": "x", "role": "session", "state": "active"},
                  {"id": "x", "role": "serving", "state": "active"}]
        plan = adapter().tick(snap(leases=leases), now=NOW)
        self.assertTrue(plan["accounts"]["session"]["frozen"])
        self.assertFalse(plan["accounts"]["build"]["frozen"])
        self.assertTrue(any("duplicate" in u
                            for u in plan["unknown_fields"]))

    def test_cross_role_duplicate_still_freezes_both(self):
        leases = [{"id": "x", "role": "build", "state": "active"},
                  {"id": "x", "role": "serving", "state": "active"}]
        plan = adapter().tick(snap(leases=leases), now=NOW)
        self.assertTrue(all(a["frozen"] for a in plan["accounts"].values()))

    def test_demand_duplicate_freezes_queue_derived_floor_kept(self):
        demand = [{"id": "d1", "kind": "session", "state": "queued"},
                  {"id": "d1", "kind": "serving", "state": "queued"}]
        out = derive_desired(snap(demand=demand))
        acct = out["accounts"]["session"]
        self.assertIsNone(acct["queue_derived"])
        self.assertEqual(acct["desired_lower_bound"], 2)  # floor bound
        self.assertTrue(any("duplicate" in u
                            for u in out["unknown_fields"]))


def old_budget_state(both=False):
    ledger = {"build": {"attempts": 1, "succeeded": 1, "failed": 0,
                        "deferred": 0},
              "serving": {"attempts": 2, "succeeded": 1, "failed": 1,
                          "deferred": 3}}
    streak = {"build": 0, "serving": 2}
    backoff = {"build": 0.0, "serving": NOW + 60}
    attempts = [{"ts": NOW - 10, "kind": "serving"},
                {"ts": NOW - 20, "kind": "build"}]
    if both:
        ledger["session"] = {"attempts": 1, "succeeded": 0, "failed": 1,
                             "deferred": 1}
        streak["session"] = 1
        backoff["session"] = NOW + 30
        attempts.append({"ts": NOW - 5, "kind": "session"})
    return {"version": 1, "attempts": attempts, "ledger": ledger,
            "fail_streak": streak, "backoff_until": backoff}


class StateMigrationTests(unittest.TestCase):
    def test_serving_only_state_migrates(self):
        budget = SharedCreateBudget(clock=lambda: NOW)
        budget.import_state(old_budget_state(), now=NOW)
        exported = budget.export_state()
        self.assertNotIn("serving", json.dumps(exported))
        self.assertEqual([a["kind"] for a in exported["attempts"]],
                         ["build", "session"])  # merged, ts-sorted
        self.assertEqual(exported["ledger"]["session"]["attempts"], 2)
        self.assertEqual(exported["fail_streak"]["session"], 2)
        self.assertEqual(exported["backoff_until"]["session"], NOW + 60)

    def test_both_keys_state_merges(self):
        budget = SharedCreateBudget(clock=lambda: NOW)
        budget.import_state(old_budget_state(both=True), now=NOW)
        exported = budget.export_state()
        self.assertNotIn("serving", json.dumps(exported))
        # ledger adds, streak/backoff take max (never add)
        self.assertEqual(exported["ledger"]["session"],
                         {"attempts": 3, "succeeded": 1, "failed": 2,
                          "deferred": 4})
        self.assertEqual(exported["fail_streak"]["session"], 2)
        self.assertEqual(exported["backoff_until"]["session"], NOW + 60)
        self.assertEqual([a["ts"] for a in exported["attempts"]],
                         [NOW - 20, NOW - 10, NOW - 5])

    def test_session_only_state_imports_and_unknown_kind_raises(self):
        budget = SharedCreateBudget(clock=lambda: NOW)
        budget.allocate({"session": 1}, now=NOW)
        state = json.loads(json.dumps(budget.export_state()))
        SharedCreateBudget(clock=lambda: NOW).import_state(state, now=NOW)
        bad = old_budget_state()
        bad["ledger"]["gpu"] = bad["ledger"].pop("serving")
        with self.assertRaises(ValueError):
            SharedCreateBudget(clock=lambda: NOW).import_state(
                bad, now=NOW)

    def test_adapter_pending_migration_id_preserved(self):
        a = adapter()
        a.import_state({
            "version": 1, "seq": 7,
            "pending": [{"id": "pending-serving-7", "role": "serving",
                         "state": "starting", "since": NOW - 10}],
            "budget": old_budget_state()}, now=NOW)
        exported = a.export_state()
        self.assertEqual(exported["pending"][0]["role"], "session")
        self.assertEqual(exported["pending"][0]["id"], "pending-serving-7")
        # pending counts as committed session: deficit 2-1=1
        plan = a.tick(snap(), now=NOW)
        self.assertEqual(actions(plan)["session"], ("wait", 0))  # backoff
        plan = a.tick(snap(), now=NOW + 61)
        self.assertEqual(actions(plan)["session"], ("ensure_session", 1))

    def test_migration_keeps_priority_and_backoff_isolation(self):
        budget = SharedCreateBudget(max_creates_per_window=1, window_s=60,
                                    clock=lambda: NOW)
        budget.import_state(old_budget_state(), now=NOW + 61)
        alloc = budget.allocate({"build": 1, "session": 1}, now=NOW + 61)
        self.assertEqual(alloc["session"]["granted"], 1)  # session first
        self.assertEqual(alloc["build"]["deferred"], 1)
        # build failure does not block session (per-kind backoff)
        budget2 = SharedCreateBudget(max_creates_per_window=None,
                                     clock=lambda: NOW)
        budget2.record_result("build", False, error_code="E", now=NOW)
        alloc = budget2.allocate({"session": 1}, now=NOW + 1)
        self.assertEqual(alloc["session"]["granted"], 1)


class ConsistencyAndGateTests(unittest.TestCase):
    def test_lease_kind_matches_kinds(self):
        self.assertEqual({k.value for k in LeaseKind}, set(KINDS))
        self.assertEqual(ALLOCATION_ORDER[0], "session")
        self.assertEqual(sorted(ALLOCATION_ORDER), sorted(KINDS))

    def test_serving_grep_gate(self):
        allowlist = {"harness/kinds.py",
                     "harness/build_supply/supply_pull.py",
                     "harness/build_rotation/README.md"}
        manifest = PAYLOAD / "manifest.json"
        if not manifest.is_file():
            manifest = HERE / "manifest.json"
        for rel in json.loads(manifest.read_text())["files"]:
            path = PAYLOAD / rel
            if not path.is_file():
                continue
            text = path.read_text(errors="ignore")
            self.assertNotIn("ensure_serving", text, rel)
            if "serving" in text:
                self.assertIn(rel, allowlist, rel)

    def test_semantic_regression_no_cross_offset(self):
        leases = [{"id": "b%d" % i, "role": "build", "state": "active"}
                  for i in range(5)]
        plan = adapter().tick(snap(leases=leases), now=NOW)
        self.assertEqual(actions(plan)["build"], ("hold", 0))
        self.assertEqual(actions(plan)["session"], ("ensure_session", 2))


if __name__ == "__main__":
    unittest.main(verbosity=2)
