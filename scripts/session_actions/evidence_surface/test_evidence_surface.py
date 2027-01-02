"""Red-phase tests for scripts/session_actions/evidence_surface/evidence_surface.py.

change_kind=infra; required test types: integration / acceptance / regression.
Scenarios:
  S1 happy       : db:evidence_events hit + ancestry ok -> PASS from 生产持久面
  S2 boundary    : audit hit; snapshot_pick DB direct read preferred
  S3 error       : sym/kw/generic hit and ancestry compare failure -> UNKNOWN only
  S4 wiring      : evidence functions exported from evidence_surface
  S5 regression  : keyword specificity and component ancestry routing unchanged
  S6 behavior    : hits_sym candidate surfaced for owner reading
  S7 lifecycle   : keyword specificity judged mechanically (row_id/corpus)
  S8 presentation: empty/UNKNOWN case keeps neutral hits and successor hint

Then contract is frozen for green/blue; do not edit these assertions.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from evidence_surface import (  # noqa: E402
    ancestry_target,
    judge_evidence,
    keyword_specific,
    snapshot_pick,
)

ROW_ID = "evidence-surface-20270102"


class TestJudgeEvidencePass(unittest.TestCase):
    def test_s1_db_evidence_events_pass_from_prod(self):
        result = judge_evidence({"db:evidence_events": 2}, ancestry="ok")
        self.assertEqual(result["verdict"], "PASS")
        self.assertIn("db:evidence_events", result["hits_prod"])
        self.assertEqual(result["source"], "生产持久面")

    def test_s2_audit_flag_audit_pass(self):
        result = judge_evidence({"audit:flag_audit": 1}, ancestry="ok")
        self.assertEqual(result["verdict"], "PASS")


class TestJudgeEvidenceUnknown(unittest.TestCase):
    def test_s3_sym_only_is_candidate_unknown_with_db_successor(self):
        result = judge_evidence({"sym:policy_audit": 3}, ancestry="ok")
        self.assertEqual(result["verdict"], "UNKNOWN")
        self.assertIn("sym:policy_audit", result["hits_sym"])
        self.assertFalse(result["hits_prod"])
        self.assertIn("DB", result["successor"])

    def test_s3_kw_only_unknown(self):
        result = judge_evidence({"kw:policy_audit": 1}, ancestry="ok")
        self.assertEqual(result["verdict"], "UNKNOWN")

    def test_s3_generic_db_keyword_blacklisted_unknown(self):
        result = judge_evidence({"db:applied": 5}, ancestry="ok")
        self.assertEqual(result["verdict"], "UNKNOWN")

    def test_s3_ancestry_unknown_not_fail(self):
        result = judge_evidence({"db:evidence_events": 1}, ancestry="unknown")
        self.assertEqual(result["verdict"], "UNKNOWN")
        self.assertNotEqual(result["verdict"], "FAIL")

    def test_s8_empty_evidence_neutral_unknown(self):
        result = judge_evidence({}, ancestry="ok")
        self.assertEqual(result["verdict"], "UNKNOWN")
        self.assertFalse(result["hits_prod"])
        self.assertFalse(result["hits_sym"])


class TestKeywordSpecific(unittest.TestCase):
    def test_s7_unique_long_keyword_true(self):
        self.assertTrue(
            keyword_specific(
                "evidence_events",
                row_id=ROW_ID,
                corpus=["evidence_events"],
            )
        )

    def test_s7_generic_keyword_false(self):
        self.assertFalse(
            keyword_specific(
                "applied",
                row_id=ROW_ID,
                corpus=["applied"],
            )
        )

    def test_s7_short_keyword_false(self):
        self.assertFalse(
            keyword_specific(
                "short",
                row_id=ROW_ID,
                corpus=["short"],
            )
        )

    def test_s7_duplicate_keyword_not_unique_false(self):
        self.assertFalse(
            keyword_specific(
                "evidence_events",
                row_id=ROW_ID,
                corpus=["evidence_events", "evidence_events"],
            )
        )


class TestSnapshotPick(unittest.TestCase):
    def test_s2_db_direct_read_preferred(self):
        self.assertEqual(
            snapshot_pick(db_row={"ts": 1}, api_row={"ts": 2}),
            ("db", {"ts": 1}),
        )

    def test_s2_api_fallback_when_db_missing(self):
        self.assertEqual(
            snapshot_pick(db_row=None, api_row={"ts": 2}),
            ("api", {"ts": 2}),
        )


class TestAncestryTarget(unittest.TestCase):
    def test_s5_dash_and_broker_target_helloworld(self):
        self.assertIn("cozzy1141/helloworld-1", str(ancestry_target("dash")))
        self.assertIn("cozzy1141/helloworld-1", str(ancestry_target("broker")))

    def test_s5_relay_and_mcp_target_bridge(self):
        self.assertIn("stickland1101/bridge", str(ancestry_target("relay")))
        self.assertIn("stickland1101/bridge", str(ancestry_target("mcp")))


if __name__ == "__main__":
    unittest.main()
