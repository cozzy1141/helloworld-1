"""bdd-threegate-keeper-20270102 red tests (unittest, frozen Then).

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios:
  S1 happy       : ready->red all entry conditions pass; green->blue with
                   bound=total=8 and diff_pct>=80 pass.
  S2 boundary    : legacy row exempt until 2027-01-05 passes; 2027-01-06 fails
                   entry with R13.
  S3 error       : entry missing ref / author==owner / missing behavior /
                   open_questions non-empty -> R13; green exit bound<total or
                   0/0 -> R15; diff_pct<80 -> R13; S6 binding not pass -> R15.
  S4 wiring      : bdd_threegate exposes gate / anchor_regress / effective_bound.
  S5 regression  : red row 0/0 can advance to green; green/blue row with changed
                   anchor auto-regresses to red; red row ignores anchor mismatch.
  S6 behavior    : one-line gate codes identify the blocking gate (R13/R15).
  S7 lifecycle   : lifecycle row carrying pointer and author!=owner passes entry.
  S8 presentation: blue->done requires S6 and S8 bindings with status=pass.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bdd_threegate import (  # noqa: E402
    anchor_regress,
    effective_bound,
    gate,
)

OWNER = "71218240"
AUTHOR = "main-20270102"
SCENARIO_REF = "scenarios/bdd-threegate-keeper-20270102.scenarios.json"
THEN_HASH = (
    "3e3e59132fb47d4650a593b94b220c75ee"
    "621de0ed5bfada349c60bd61de841b"
)
ALL_KINDS = [
    "happy",
    "boundary",
    "error",
    "wiring",
    "regression",
    "behavior",
    "lifecycle",
    "presentation",
]
EXAMPLE_MAPPING = {
    "rules": ["入口只判一次", "追溯只在出口判R15"],
    "examples": ["红行0/0可派绿", "共用断言不计bound"],
    "open_questions": [],
}


def _ready_row(**overrides):
    row = {
        "id": "bdd-threegate-row",
        "owner": OWNER,
        "color": "ready",
        "status": "ready",
        "scenario_ref": SCENARIO_REF,
        "scenario_author": AUTHOR,
        "then_hash": THEN_HASH,
        "kinds": list(ALL_KINDS),
        "example_mapping": dict(EXAMPLE_MAPPING),
    }
    row.update(overrides)
    return row


def _color_row(color, **overrides):
    row = _ready_row(color=color, status=color, phase=color)
    row.update(overrides)
    return row


def _exempt_row(**overrides):
    row = {
        "id": "legacy-row",
        "owner": OWNER,
        "color": "ready",
        "status": "ready",
        "bdd_exempt_until": "2027-01-05",
    }
    row.update(overrides)
    return row


class TestGateReadyToRed(unittest.TestCase):
    """S1 happy / S3 error / S7 lifecycle entry gate."""

    def test_s1_ready_to_red_passes_all_four_entry_conditions(self):
        out = gate(_ready_row(), "ready->red")
        self.assertEqual(out, {"ok": True, "codes": []})

    def test_s7_lifecycle_row_with_pointer_and_author_not_owner_passes(self):
        row = _ready_row(
            id="lifecycle-row-1",
            color="ready",
            status="ready",
            kinds=list(ALL_KINDS),
            scenario_author=AUTHOR,
            owner=OWNER,
        )
        out = gate(row, "ready->red")
        self.assertIs(out["ok"], True)
        self.assertEqual(out["codes"], [])

    def test_s3_missing_scenario_ref_blocks_with_r13(self):
        row = _ready_row()
        row.pop("scenario_ref")
        out = gate(row, "ready->red")
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s3_author_equal_owner_blocks_with_r13(self):
        out = gate(_ready_row(scenario_author=OWNER), "ready->red")
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s3_kinds_missing_behavior_blocks_with_r13(self):
        kinds = [k for k in ALL_KINDS if k != "behavior"]
        out = gate(_ready_row(kinds=kinds), "ready->red")
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s3_non_empty_open_questions_blocks_with_r13(self):
        mapping = dict(EXAMPLE_MAPPING, open_questions=["红卡>0"])
        out = gate(_ready_row(example_mapping=mapping), "ready->red")
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])


class TestGateRedToGreen(unittest.TestCase):
    """S5 regression: trace is not judged on the red entry exit."""

    def test_s5_red_row_zero_zero_trace_can_advance_to_green(self):
        row = _color_row(
            "red",
            trace_bound=0,
            trace_total=0,
            bindings=[],
        )
        out = gate(row, "red->green")
        self.assertIs(out["ok"], True)
        self.assertNotIn("R15", out.get("codes", []))


class TestGateGreenToBlue(unittest.TestCase):
    """S1 happy / S3 error / S6 behavior trace + diff exit gate."""

    def test_s1_green_to_blue_bound_total_8_and_diff_80_passes(self):
        row = _color_row(
            "green",
            trace_bound=8,
            trace_total=8,
            diff_pct=80,
        )
        out = gate(row, "green->blue")
        self.assertEqual(out, {"ok": True, "codes": []})

    def test_s3_green_to_blue_bound_less_than_total_blocks_r15(self):
        row = _color_row(
            "green",
            trace_bound=7,
            trace_total=8,
            diff_pct=90,
        )
        out = gate(row, "green->blue")
        self.assertIs(out["ok"], False)
        self.assertIn("R15", out["codes"])

    def test_s3_green_to_blue_bound_total_zero_blocks_r15(self):
        row = _color_row(
            "green",
            trace_bound=0,
            trace_total=0,
            diff_pct=90,
        )
        out = gate(row, "green->blue")
        self.assertIs(out["ok"], False)
        self.assertIn("R15", out["codes"])

    def test_s3_green_to_blue_diff_below_80_blocks_r13(self):
        row = _color_row(
            "green",
            trace_bound=8,
            trace_total=8,
            diff_pct=79,
        )
        out = gate(row, "green->blue")
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])


class TestGateBlueToDone(unittest.TestCase):
    """S8 presentation: blue->done requires S6 and S8 bindings pass."""

    @staticmethod
    def _binding(scenario, status):
        return {
            "id": scenario,
            "scenario": scenario,
            "scenario_id": scenario,
            "status": status,
        }

    def test_s8_blue_to_done_with_s6_and_s8_pass_succeeds(self):
        row = _color_row(
            "blue",
            bindings=[
                self._binding("S6", "pass"),
                self._binding("S8", "pass"),
            ],
        )
        out = gate(row, "blue->done")
        self.assertEqual(out, {"ok": True, "codes": []})

    def test_s3_s6_binding_not_pass_blocks_r15(self):
        row = _color_row(
            "blue",
            bindings=[
                self._binding("S6", "fail"),
                self._binding("S8", "pass"),
            ],
        )
        out = gate(row, "blue->done")
        self.assertIs(out["ok"], False)
        self.assertIn("R15", out["codes"])

    def test_s8_missing_s6_binding_blocks_r15(self):
        row = _color_row(
            "blue",
            bindings=[self._binding("S8", "pass")],
        )
        out = gate(row, "blue->done")
        self.assertIs(out["ok"], False)
        self.assertIn("R15", out["codes"])

    def test_s8_missing_s8_binding_blocks_r15(self):
        row = _color_row(
            "blue",
            bindings=[self._binding("S6", "pass")],
        )
        out = gate(row, "blue->done")
        self.assertIs(out["ok"], False)
        self.assertIn("R15", out["codes"])


class TestGateExemption(unittest.TestCase):
    """S2 boundary: legacy exemption until 2027-01-05, expired 2027-01-06."""

    def test_s2_exempt_before_deadline_passes_ready_to_red(self):
        out = gate(_exempt_row(), "ready->red", today="2027-01-02")
        self.assertIs(out["ok"], True)
        self.assertIs(out.get("exempt"), True)

    def test_s2_exempt_on_deadline_day_still_passes(self):
        out = gate(_exempt_row(), "ready->red", today="2027-01-05")
        self.assertIs(out["ok"], True)
        self.assertIs(out.get("exempt"), True)

    def test_s2_expired_exempt_blocks_ready_to_red_with_r13(self):
        out = gate(_exempt_row(), "ready->red", today="2027-01-06")
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s2_exempt_applies_to_all_three_gates_before_deadline(self):
        row = _exempt_row(
            trace_bound=0,
            trace_total=8,
            diff_pct=10,
            bindings=[],
        )
        for transition in ("ready->red", "green->blue", "blue->done"):
            with self.subTest(transition=transition):
                out = gate(row, transition, today="2027-01-02")
                self.assertIs(out["ok"], True)
                self.assertIs(out.get("exempt"), True)


class TestAnchorRegress(unittest.TestCase):
    """S5 regression: changed scenario anchor auto-regresses green/blue."""

    def test_s5_green_row_with_mismatched_anchor_regresses(self):
        row = _color_row("green", then_hash="changed-anchor")
        self.assertIs(anchor_regress(row, THEN_HASH), True)

    def test_s5_blue_row_with_mismatched_anchor_regresses(self):
        row = _color_row("blue", then_hash="changed-anchor")
        self.assertIs(anchor_regress(row, THEN_HASH), True)

    def test_s5_green_row_with_matching_anchor_does_not_regress(self):
        row = _color_row("green", then_hash=THEN_HASH)
        self.assertIs(anchor_regress(row, THEN_HASH), False)

    def test_s5_blue_row_with_matching_anchor_does_not_regress(self):
        row = _color_row("blue", then_hash=THEN_HASH)
        self.assertIs(anchor_regress(row, THEN_HASH), False)

    def test_s5_red_row_with_mismatched_anchor_does_not_regress(self):
        row = _color_row("red", then_hash="changed-anchor")
        self.assertIs(anchor_regress(row, THEN_HASH), False)


class TestEffectiveBound(unittest.TestCase):
    """S1/S6: shared assertion point across multiple Then counts once."""

    def test_shared_assertion_point_across_then_counts_once(self):
        bindings = [
            {"then": "S1", "file": "test_a.py", "line": 10,
             "name": "test_shared"},
            {"then": "S2", "file": "test_a.py", "line": 10,
             "name": "test_shared"},
            {"then": "S3", "file": "test_a.py", "line": 20,
             "name": "test_other"},
        ]
        self.assertEqual(effective_bound(bindings), 2)

    def test_unique_assertion_points_equal_effective_bound(self):
        bindings = [
            {"then": "S1", "file": "test_a.py", "line": 10,
             "name": "test_one"},
            {"then": "S2", "file": "test_a.py", "line": 20,
             "name": "test_two"},
            {"then": "S3", "file": "test_b.py", "line": 10,
             "name": "test_one"},
        ]
        self.assertEqual(effective_bound(bindings), 3)

    def test_empty_bindings_have_zero_effective_bound(self):
        self.assertEqual(effective_bound([]), 0)


if __name__ == "__main__":
    unittest.main()
