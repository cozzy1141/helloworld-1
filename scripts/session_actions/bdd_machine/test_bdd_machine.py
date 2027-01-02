"""bdd-machine-keeper-20270102 red tests (unittest, frozen Then).

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios pointer: scenarios/bdd-machine-keeper-20270102.scenarios.json

  S1 happy       : valid row (pointer + matching then_hash + trace 8/8 +
                   count 8 + author != owner) passes bdd_gate with no codes.
  S2 boundary    : legacy exemption valid on 2027-01-02, expired on
                   2027-01-06; whitespace-stripped Then hash is stable.
  S3 error       : bound<total, count=0, author==owner/missing -> R13;
                   tampered scenarios vs then_hash -> R11.
  S4 wiring      : module exposes compute_then_hash/bdd_gate/migrate_exempt/
                   pkg_pointer used by keeper tick/harvest/validator.
  S5 regression  : migration marks only unanchored blue/red/ready rows and
                   skips scenario_ref rows and bdd_no_exempt new rows.
  S6 behavior    : pkg_pointer output lets owner read pointer + hash prefix
                   + scenario_count from the package.
  S7 lifecycle   : migration stamps bdd_exempt_until=2027-01-05 on legacy rows.
  S8 presentation: package pointer omits full scenarios Then prose.
"""
import hashlib
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bdd_machine import (  # noqa: E402
    bdd_gate,
    compute_then_hash,
    migrate_exempt,
    pkg_pointer,
)

SCENARIO_REF = "scenarios/bdd-machine-keeper-20270102.scenarios.json"
THEN_HASH = "94c61f25fe381968cd2fc99b151cb1964aff4ed7fae54f933f9e96b4ebc2268a"
SCENARIO_AUTHOR = "main-20270102"
OWNER = "71218240"
EXEMPT_UNTIL = "2027-01-05"


def _canonical_hash(scenarios):
    normalized = []
    for item in scenarios:
        normalized.append({
            "id": item.get("id"),
            "kind": item.get("kind"),
            "then": (item.get("then") or "").strip(),
        })
    raw = json.dumps(
        normalized,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _scenarios():
    return [
        {"id": "S1", "kind": "happy", "then": "门过,包带指针不带全文"},
        {"id": "S2", "kind": "boundary", "then": "豁免期不卡在飞,过期拦派R13"},
        {"id": "S3", "kind": "error", "then": "R13/R11拦"},
        {"id": "S4", "kind": "wiring", "then": "tick三数进一行,harvest同步bdd"},
        {"id": "S5", "kind": "regression", "then": "口径保留,基线不变"},
        {"id": "S6", "kind": "behavior", "then": "可指认BDD门三数"},
        {"id": "S7", "kind": "lifecycle", "then": "带指针且author!=owner"},
        {"id": "S8", "kind": "presentation", "then": "无scenarios全文散文"},
    ]


def _valid_row():
    scenarios = _scenarios()
    return {
        "id": "row-valid-1",
        "scenario_ref": SCENARIO_REF,
        "scenario_author": SCENARIO_AUTHOR,
        "owner": OWNER,
        "scenarios": scenarios,
        "then_hash": _canonical_hash(scenarios),
        "bdd": {
            "scenario_count": 8,
            "trace_bound": 8,
            "trace_total": 8,
        },
    }


class TestComputeThenHash(unittest.TestCase):
    """S1/S2/S3 canonical Then hash algorithm."""

    def test_s1_canonical_hash_matches_frozen_spec_with_unicode(self):
        rows = [
            {"id": "S1", "kind": "happy", "then": "  中文 Then  "},
            {"id": "S2", "kind": "boundary", "then": "x"},
        ]
        expected = _canonical_hash(rows)
        actual = compute_then_hash(rows)
        self.assertEqual(actual, expected)
        self.assertEqual(len(actual), 64)

    def test_s1_same_input_produces_same_hash(self):
        rows = _scenarios()
        self.assertEqual(compute_then_hash(rows), compute_then_hash(rows))

    def test_s3_one_char_then_change_changes_hash(self):
        base = [{"id": "S1", "kind": "happy", "then": "门过"}]
        changed = [{"id": "S1", "kind": "happy", "then": "门拦"}]
        self.assertNotEqual(
            compute_then_hash(base),
            compute_then_hash(changed),
        )

    def test_s2_leading_and_trailing_whitespace_is_ignored(self):
        padded = [{"id": "S1", "kind": "happy", "then": "  门过  "}]
        plain = [{"id": "S1", "kind": "happy", "then": "门过"}]
        self.assertEqual(
            compute_then_hash(padded),
            compute_then_hash(plain),
        )


class TestBddGateThreeNumberGate(unittest.TestCase):
    """S1 happy / S2 boundary / S3 error gate verdicts."""

    def test_s1_valid_row_passes_with_empty_codes(self):
        out = bdd_gate(_valid_row())
        self.assertEqual(out, {"ok": True, "codes": []})

    def test_s2_trace_bound_less_than_total_blocks_with_r13(self):
        row = _valid_row()
        row["bdd"]["trace_bound"] = 7
        row["bdd"]["trace_total"] = 8
        out = bdd_gate(row)
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s3_scenario_count_zero_blocks_with_r13(self):
        row = _valid_row()
        row["bdd"]["scenario_count"] = 0
        out = bdd_gate(row)
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s3_scenario_author_equal_to_owner_blocks_with_r13(self):
        row = _valid_row()
        row["scenario_author"] = row["owner"]
        out = bdd_gate(row)
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s3_missing_scenario_author_blocks_with_r13(self):
        row = _valid_row()
        del row["scenario_author"]
        out = bdd_gate(row)
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])

    def test_s3_then_hash_mismatch_with_scenarios_blocks_with_r11(self):
        row = _valid_row()
        row["scenarios"][0]["then"] += "改"
        out = bdd_gate(row)
        self.assertIs(out["ok"], False)
        self.assertIn("R11", out["codes"])


class TestBddGateExemption(unittest.TestCase):
    """S2 boundary / S7 lifecycle exemption window."""

    def test_s2_valid_exemption_before_deadline_passes_with_exempt_true(self):
        row = {
            "id": "legacy-1",
            "owner": OWNER,
            "bdd_exempt_until": EXEMPT_UNTIL,
        }
        out = bdd_gate(row, today="2027-01-02")
        self.assertIs(out["ok"], True)
        self.assertIs(out.get("exempt"), True)

    def test_s2_expired_exemption_blocks_with_r13(self):
        row = {
            "id": "legacy-2",
            "owner": OWNER,
            "bdd_exempt_until": EXEMPT_UNTIL,
        }
        out = bdd_gate(row, today="2027-01-06")
        self.assertIs(out["ok"], False)
        self.assertIn("R13", out["codes"])


class TestMigrateExempt(unittest.TestCase):
    """S7 lifecycle migration / S5 regression exclusions."""

    def test_s7_marks_unanchored_blue_red_ready_and_returns_ids(self):
        rows = [
            {"id": "blue-1", "status": "blue", "color": "blue",
             "phase": "blue"},
            {"id": "red-1", "status": "red", "color": "red",
             "phase": "red"},
            {"id": "ready-1", "status": "ready", "color": "ready",
             "phase": "ready"},
        ]
        migrated = migrate_exempt(rows, today="2027-01-02")
        self.assertEqual(
            sorted(migrated),
            sorted(["blue-1", "red-1", "ready-1"]),
        )
        for row in rows:
            self.assertEqual(row.get("bdd_exempt_until"), EXEMPT_UNTIL)

    def test_s5_existing_scenario_ref_row_is_not_marked(self):
        row = _valid_row()
        row.update({"status": "ready", "color": "ready", "phase": "ready"})
        other = {
            "id": "blue-2",
            "status": "blue",
            "color": "blue",
            "phase": "blue",
        }
        migrated = migrate_exempt([row, other], today="2027-01-02")
        self.assertIn("blue-2", migrated)
        self.assertNotIn(row["id"], migrated)
        self.assertIsNone(row.get("bdd_exempt_until"))
        self.assertEqual(other.get("bdd_exempt_until"), EXEMPT_UNTIL)

    def test_s5_bdd_no_exempt_new_row_is_not_marked(self):
        row = {
            "id": "new-1",
            "status": "ready",
            "color": "ready",
            "phase": "ready",
            "bdd_no_exempt": True,
        }
        migrated = migrate_exempt([row], today="2027-01-02")
        self.assertNotIn("new-1", migrated)
        self.assertIsNone(row.get("bdd_exempt_until"))


class TestPkgPointer(unittest.TestCase):
    """S6 behavior / S8 presentation package pointer text."""

    def test_s6_pointer_text_contains_ref_hash_prefix_and_count(self):
        row = _valid_row()
        row["then_hash"] = THEN_HASH
        row["scenario_count"] = 8
        text = pkg_pointer(row)
        self.assertIsInstance(text, str)
        self.assertIn(SCENARIO_REF, text)
        self.assertIn(THEN_HASH[:8], text)
        self.assertIn("8", text)

    def test_s8_pointer_text_omits_full_scenarios_then_prose(self):
        row = _valid_row()
        marker = "UNIQUE_FULL_THEN_PROSE_MUST_NOT_APPEAR"
        row["scenarios"] = [
            {"id": "S1", "kind": "happy", "then": marker},
        ]
        text = pkg_pointer(row)
        self.assertNotIn(marker, text)


if __name__ == "__main__":
    unittest.main()
