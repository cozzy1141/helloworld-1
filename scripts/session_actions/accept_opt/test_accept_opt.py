"""keeper-accept-opt-20270101 red tests (unittest).

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios:
  S1 happy      : production-persistent keyword hit + deployed ancestry -> PASS/生产持久面.
  S2 boundary   : dash-only hit -> UNKNOWN/dash候选; attempt<3 not escalated.
  S3 error      : dash-only hit without spec row -> must not PASS.
  S4 wiring     : blue row enters accept list, ready row does not; probe
                  registration records ancestry + normalized merged keywords idempotently.
  S5 regression : ready rows still dispatch (not swallowed by accept list);
                  state migration resets escalation streak.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from accept_opt import (  # noqa: E402
    accept_list,
    escalation_list,
    judge_source,
    register_probe,
)


class TestJudgeSource(unittest.TestCase):
    """S1/S2/S3 probe verdict and source labeling."""

    def test_s1_prod_hit_with_ancestry_is_pass_from_prod_persistence(self):
        out = judge_source(
            hits_prod=["accept"],
            hits_dash=[],
            ancestry_ok=True,
        )
        self.assertEqual(out["verdict"], "PASS")
        self.assertEqual(out["source"], "生产持久面")

    def test_s2_dash_only_hit_is_unknown_candidate(self):
        out = judge_source(
            hits_prod=[],
            hits_dash=["accept"],
            ancestry_ok=True,
        )
        self.assertEqual(out["verdict"], "UNKNOWN")
        self.assertEqual(out["source"], "dash候选")

    def test_s3_dash_only_without_spec_is_not_pass(self):
        out = judge_source(
            hits_prod=[],
            hits_dash=["accept"],
            ancestry_ok=False,
            has_spec=False,
        )
        self.assertNotEqual(out["verdict"], "PASS")


class TestAcceptList(unittest.TestCase):
    """S4 wiring / S5 regression: only blue rows enter accept list."""

    def test_only_blue_row_is_accept_listed(self):
        rows = [
            {"id": "blue-1", "color": "blue", "status": "blue"},
            {"id": "ready-1", "color": "ready", "status": "ready"},
        ]
        accepted = accept_list(rows)
        accepted_ids = [
            r["id"] if isinstance(r, dict) else r for r in accepted
        ]
        self.assertIn("blue-1", accepted_ids)
        self.assertNotIn("ready-1", accepted_ids)
        self.assertEqual(len(accepted_ids), 1)

    def test_ready_row_remains_outside_accept_list_for_dispatch(self):
        rows = [
            {"id": "ready-2", "color": "ready", "status": "ready"},
        ]
        self.assertEqual(accept_list(rows), [])


class TestEscalationList(unittest.TestCase):
    """S2 boundary / S5 regression escalation accounting."""

    def test_attempt_at_least_3_for_three_rounds_is_escalated(self):
        rows = [
            {"id": f"r{i}", "progress_key": "pk-esc", "attempt": 3,
             "status": "running"}
            for i in range(1, 4)
        ]
        escalated = escalation_list(rows)
        ids = [r["id"] if isinstance(r, dict) else r for r in escalated]
        self.assertEqual(len(ids), 1)
        self.assertIn("r3", ids)

    def test_attempt_below_3_is_not_escalated(self):
        rows = [
            {"id": f"l{i}", "progress_key": "pk-low", "attempt": 2,
             "status": "running"}
            for i in range(1, 4)
        ]
        self.assertEqual(escalation_list(rows), [])

    def test_state_migration_resets_escalation_count(self):
        rows = [
            {"id": "m1", "progress_key": "pk-mig", "attempt": 3,
             "status": "running"},
            {"id": "m2", "progress_key": "pk-mig", "attempt": 3,
             "status": "running"},
            {"id": "m3", "progress_key": "pk-mig", "attempt": 3,
             "status": "merged"},
        ]
        self.assertEqual(escalation_list(rows), [])


class TestRegisterProbe(unittest.TestCase):
    """S4 wiring: ancestry registration and keyword merge are idempotent."""

    def test_register_probe_writes_ancestry_and_merges_keywords_idempotently(self):
        row = {
            "id": "probe-1",
            "true_row_probe": {"keywords": ["keep"]},
        }
        register_probe(row, "deadbeef", [" b ", "a", "b"])
        probe = row["true_row_probe"]
        self.assertEqual(probe["ancestry"], "deadbeef")
        self.assertEqual(sorted(probe["keywords"]), ["a", "b", "keep"])

        first = (probe["ancestry"], sorted(probe["keywords"]))
        register_probe(row, "deadbeef", [" b ", "a", "b"])
        second = (
            row["true_row_probe"]["ancestry"],
            sorted(row["true_row_probe"]["keywords"]),
        )
        self.assertEqual(first, second)
        self.assertEqual(len(row["true_row_probe"]["keywords"]), 3)


if __name__ == "__main__":
    unittest.main()
