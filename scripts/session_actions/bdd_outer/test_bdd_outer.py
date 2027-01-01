"""bdd-outer-keeper-20270101 red tests (unittest, frozen Then).

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios:
  S1 happy      : structured scenarios preserved with id/kind.
  S2 boundary   : string scenarios normalized; red card only on open questions.
  S3 error      : infra missing S6/S7 coverage; page containing Error -> UNKNOWN.
  S4 wiring     : bdd_outer module exposes the keeper/probe helper surface.
  S5 regression : code rows do not require S6/S7; plain rows stay untouched.
  S6 behavior   : UI/infra coverage requires behavior kind (S6).
  S7 lifecycle  : ops_decision creates deterministic lifecycle row with S7.
  S8 presentation: healthy page assertions PASS from 页面断言; no Error text.
"""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bdd_outer import (  # noqa: E402
    judge_page_assertions,
    lifecycle_rows,
    missing_scenario_kinds,
    normalize_scenarios,
    red_cards,
)

S1_TO_S5 = [
    {"id": "S1", "kind": "happy"},
    {"id": "S2", "kind": "boundary"},
    {"id": "S3", "kind": "error"},
    {"id": "S4", "kind": "wiring"},
    {"id": "S5", "kind": "regression"},
]


def _as_text(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, default=str)


class TestNormalizeScenarios(unittest.TestCase):
    """S1 happy / S2 boundary normalization contract."""

    def test_s1_structured_scenarios_keep_id_and_kind(self):
        out = normalize_scenarios(
            [{"id": "S1", "kind": "happy", "then": "x"}]
        )
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["id"], "S1")
        self.assertEqual(out[0]["kind"], "happy")

    def test_s2_string_scenarios_parse_into_two_structured_rows(self):
        out = normalize_scenarios("S1 happy x;S6 behavior y")
        self.assertEqual(len(out), 2)
        self.assertTrue(all(isinstance(row, dict) for row in out))
        self.assertEqual([row["id"] for row in out], ["S1", "S6"])
        self.assertEqual([row["kind"] for row in out],
                         ["happy", "behavior"])
        self.assertEqual([row["then"] for row in out], ["x", "y"])


class TestMissingScenarioKinds(unittest.TestCase):
    """S3 error / S5 regression / S6 behavior coverage gates."""

    def test_s3_infra_missing_s6_and_s7(self):
        missing = missing_scenario_kinds("infra", list(S1_TO_S5))
        self.assertIn("S6", missing)
        self.assertIn("S7", missing)

    def test_s5_code_missing_does_not_require_s6_or_s7(self):
        missing = missing_scenario_kinds("code", list(S1_TO_S5))
        self.assertNotIn("S6", missing)
        self.assertNotIn("S7", missing)

    def test_s6_ui_missing_includes_s6_and_s8(self):
        missing = missing_scenario_kinds("ui", list(S1_TO_S5))
        self.assertIn("S6", missing)
        self.assertIn("S8", missing)


class TestLifecycleRows(unittest.TestCase):
    """S7 lifecycle / S5 regression and idempotent dedup."""

    def test_s7_ops_decision_builds_lifecycle_row_with_s7(self):
        rows = [{"id": "r1", "ops_decision": "移除源 colab"}]
        out = lifecycle_rows(rows)
        self.assertEqual(len(out), 1)
        self.assertTrue(out[0]["id"].startswith("lifecycle-r1-"))
        self.assertIn("S7", _as_text(out[0]))

    def test_s5_plain_row_without_ops_decision_is_not_lifecycle(self):
        rows = [{"id": "r2", "task": "停用旧flag"}]
        self.assertEqual(lifecycle_rows(rows), [])

    def test_s7_lifecycle_row_id_is_idempotent(self):
        first = lifecycle_rows(
            [{"id": "r3", "ops_decision": "关 ensure"}]
        )
        second = lifecycle_rows(
            [{"id": "r3", "ops_decision": "关 ensure"}]
        )
        self.assertEqual(len(first), 1)
        self.assertEqual(len(second), 1)
        self.assertEqual(first[0]["id"], second[0]["id"])


class TestRedCards(unittest.TestCase):
    """S2 boundary / S5 regression red card detection."""

    def test_s2_open_question_collects_one_red_card_for_row(self):
        rows = [{
            "id": "r2",
            "example_mapping": {
                "rules": [],
                "examples": [],
                "open_questions": ["未决?"],
            },
        }]
        cards = red_cards(rows)
        self.assertEqual(len(cards), 1)
        self.assertIn("r2", _as_text(cards))

    def test_s5_empty_open_questions_is_not_red_card(self):
        rows = [{
            "id": "r3",
            "example_mapping": {
                "rules": [],
                "examples": [],
                "open_questions": [],
            },
        }]
        self.assertEqual(red_cards(rows), [])


class TestJudgePageAssertions(unittest.TestCase):
    """S8 presentation / S3 error probe verdicts."""

    def test_s8_healthy_page_passes_from_page_assertions(self):
        out = judge_page_assertions(
            page_text="状态 正常",
            assertions=[
                {"contains": "正常"},
                {"not_contains": "Error"},
            ],
            ancestry_ok=True,
        )
        self.assertEqual(out["verdict"], "PASS")
        self.assertEqual(out["source"], "页面断言")

    def test_s3_page_containing_error_is_unknown(self):
        out = judge_page_assertions(
            page_text="状态 正常 Error",
            assertions=[
                {"contains": "正常"},
                {"not_contains": "Error"},
            ],
            ancestry_ok=True,
        )
        self.assertEqual(out["verdict"], "UNKNOWN")

    def test_s3_missing_ancestry_is_unknown(self):
        out = judge_page_assertions(
            page_text="状态 正常",
            assertions=[
                {"contains": "正常"},
                {"not_contains": "Error"},
            ],
            ancestry_ok=False,
        )
        self.assertEqual(out["verdict"], "UNKNOWN")


if __name__ == "__main__":
    unittest.main()
