"""Red-phase tests for scripts/session_actions/db_hub_ci_ingest/ci_ingest.py.

db-hub-ci-ingest red段 (unittest, frozen Then; green/blue must not edit tests).
change_kind=api+infra; required test types: unit / integration / contract /
acceptance / regression.
then_hash: fda06f770f7e5c19d01ca4b313064ece21b8f07ce1a46a196b5ae8fa6d3eaf40
scenario_author: main-20270102; owner: d782b2bc; blind-written steps.
true_row_keywords: ci_ingest_ok, data_backpressure_429
evidence_spec: {"component": "relay", "surface": "db", "keyword": "ci_ingest_ok"}

Scenarios:
  S1 happy       : one ingest lands ci_runs + trace blob + envelope +
                   evidence_events(ci_ingest_ok), all reconcilable by run_id.
  S2 boundary    : duplicate run is idempotent; blob over max_blob_bytes ->
                   rejected 429 data_backpressure_429 with no half-write;
                   long-poll 25s empty keeps cursor, new row wakes it.
  S3 error       : missing envelope field / bad trace checksum / anchor
                   mismatch are typed rejections with rollback for store writes.
  S4 wiring      : exit gate reads table (deliverable/table), empty store and
                   mismatched then_hash stay unverified (never fake done).
  S5 regression  : file harvest vs table reconcile prefers table, falls back
                   to file when table absent.
  S6 behavior    : run row view exposes verdict badge and trace link pointing
                   at the trace sha256 (dash text-assertable objects).
  S7 lifecycle   : source_lifecycle disable answers four questions with
                   history retained; enable restores via cursor.
  S8 presentation: expected-empty is neutral without "Error"; real ingest
                   fault is error-tone with reason.

The production data-api append/query contract is not in this repo yet; the
in-memory CiIngestStore is the frozen interface double the green phase adapts.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ci_ingest import (  # noqa: E402
    CiIngestStore,
    ingest,
    exit_gate,
    poll,
    reconcile,
    run_row_view,
    empty_state,
    source_lifecycle,
)

ROW_ID = "db-hub-ci-ingest"
THEN_HASH = "th1"
TRACE_SHA = "s1"


def _run(**overrides):
    run = {
        "run_id": 101,
        "head_sha": "abc",
        "then_hash": THEN_HASH,
        "row_id": ROW_ID,
        "verdict": "pass",
    }
    run.update(overrides)
    return run


def _trace(**overrides):
    trace = {"sha256": TRACE_SHA, "bytes": 10, "checksum_ok": True}
    trace.update(overrides)
    return trace


def _envelope(**overrides):
    envelope = {
        "row_id": ROW_ID,
        "run_id": 101,
        "head_sha": "abc",
        "then_hash": THEN_HASH,
    }
    envelope.update(overrides)
    return envelope


def _ingest(store, run=None, trace=None, envelope=None):
    return ingest(
        store,
        run=run if run is not None else _run(),
        trace=trace if trace is not None else _trace(),
        envelope=envelope if envelope is not None else _envelope(),
    )


def _assert_three_tables_empty(testcase, store):
    testcase.assertEqual(len(store.ci_runs), 0)
    testcase.assertEqual(len(store.blobs), 0)
    testcase.assertEqual(len(store.envelopes), 0)


class TestS1HappyIngest(unittest.TestCase):
    def test_s1_one_ingest_lands_three_parts_with_evidence(self):
        """S1 happy: ci_runs + trace blob + envelope + evidence ci_ingest_ok."""
        store = CiIngestStore()
        result = _ingest(store)

        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["evidence"], "ci_ingest_ok")
        self.assertIn(101, store.ci_runs)
        self.assertIn(TRACE_SHA, store.blobs)
        self.assertIn(ROW_ID, store.envelopes)
        self.assertIn("ci_ingest_ok", store.evidence_events)
        # The three landed parts are reconcilable by the same run anchor.
        self.assertEqual(store.ci_runs[101]["run_id"], 101)
        self.assertEqual(store.ci_runs[101]["head_sha"], "abc")
        self.assertEqual(store.ci_runs[101]["then_hash"], THEN_HASH)


class TestS2Boundary(unittest.TestCase):
    def test_s2_duplicate_run_is_idempotent(self):
        """S2 boundary: second ingest of same run is duplicate, no double rows."""
        store = CiIngestStore()
        first = _ingest(store)
        self.assertEqual(first["status"], "ok")
        events_after_first = len(store.evidence_events)

        second = _ingest(store)
        self.assertEqual(second["status"], "duplicate")
        self.assertEqual(len(store.ci_runs), 1)
        self.assertEqual(len(store.evidence_events), events_after_first)

    def test_s2_blob_over_max_bytes_rejected_429_no_half_write(self):
        """S2 boundary: over-limit blob -> 429 data_backpressure_429, all empty."""
        store = CiIngestStore(max_blob_bytes=5)
        result = _ingest(store, trace=_trace(bytes=10))

        self.assertEqual(result["status"], "rejected")
        self.assertEqual(result["error"], "data_backpressure_429")
        self.assertEqual(result["http"], 429)
        _assert_three_tables_empty(self, store)

    def test_s2_long_poll_empty_keeps_cursor_then_wakes_on_new_row(self):
        """S2 boundary: 25s empty long-poll keeps cursor; new row advances it."""
        store = CiIngestStore()
        rows, cursor = poll(store, cursor=7, wait_s=25)
        self.assertEqual(rows, [])
        self.assertEqual(cursor, 7)

        landed = _ingest(store)
        self.assertEqual(landed["status"], "ok")
        rows, cursor = poll(store, cursor=0)
        self.assertTrue(
            any(
                isinstance(row, dict) and row.get("run_id") == 101
                for row in rows
            ),
            f"expected run 101 in poll rows, got {rows!r}",
        )
        self.assertGreater(cursor, 0)


class TestS3Errors(unittest.TestCase):
    def test_s3_missing_envelope_field_rejected_and_rolled_back(self):
        """S3 error: envelope missing then_hash -> missing_field:* + empty tables."""
        store = CiIngestStore()
        envelope = _envelope()
        del envelope["then_hash"]
        result = _ingest(store, envelope=envelope)

        self.assertEqual(result["status"], "rejected")
        self.assertTrue(
            str(result["error"]).startswith("missing_field:"),
            f"expected missing_field:* error, got {result.get('error')!r}",
        )
        _assert_three_tables_empty(self, store)

    def test_s3_trace_checksum_mismatch_rejected_and_rolled_back(self):
        """S3 error: checksum_ok=False -> trace_checksum_mismatch, empty tables."""
        store = CiIngestStore()
        result = _ingest(store, trace=_trace(checksum_ok=False))

        self.assertEqual(result["status"], "rejected")
        self.assertEqual(result["error"], "trace_checksum_mismatch")
        _assert_three_tables_empty(self, store)

    def test_s3_anchor_mismatch_rejected(self):
        """S3 error: envelope head_sha differs from run -> anchor_mismatch."""
        store = CiIngestStore()
        result = _ingest(store, envelope=_envelope(head_sha="different"))

        self.assertEqual(result["status"], "rejected")
        self.assertEqual(result["error"], "anchor_mismatch")


class TestS4WiringExitGate(unittest.TestCase):
    def test_s4_exit_gate_reads_table_after_ingest(self):
        """S4 wiring: successful ingest makes exit gate deliverable from table."""
        store = CiIngestStore()
        _ingest(store)
        gate = exit_gate(store, ROW_ID)

        self.assertEqual(gate["verdict"], "deliverable")
        self.assertEqual(gate["source"], "table")

    def test_s4_empty_store_is_unverified_not_fake_done(self):
        """S4 wiring: empty store stays unverified, never pretends done."""
        gate = exit_gate(CiIngestStore(), ROW_ID)
        self.assertEqual(gate["verdict"], "unverified")

    def test_s4_then_hash_mismatch_stays_unverified(self):
        """S4 wiring: table then_hash differing from expected -> unverified."""
        store = CiIngestStore()
        _ingest(store)
        gate = exit_gate(store, ROW_ID, then_hash="other")
        self.assertEqual(gate["verdict"], "unverified")


class TestS5RegressionReconcile(unittest.TestCase):
    def test_s5_table_wins_when_file_and_table_disagree(self):
        """S5 regression: table verdict overrides conflicting file envelope."""
        result = reconcile(
            file_env={"verdict": "blocked"},
            table_env={"verdict": "deliverable"},
        )
        self.assertEqual(result, {"verdict": "deliverable", "source": "table"})

    def test_s5_file_fallback_when_table_absent(self):
        """S5 regression: absent table falls back to legacy file envelope."""
        result = reconcile(
            file_env={"verdict": "blocked"},
            table_env=None,
        )
        self.assertEqual(result, {"verdict": "blocked", "source": "file"})


class TestS6BehaviorRunRowView(unittest.TestCase):
    def test_s6_run_row_shows_verdict_badge_and_trace_link(self):
        """S6 behavior: dash row exposes pass badge and trace sha link."""
        view = run_row_view(
            {"run_id": 101, "verdict": "pass", "trace_sha256": TRACE_SHA}
        )
        self.assertIn("pass", view["badge"])
        self.assertIn(TRACE_SHA, view["trace_link"])


class TestS7Lifecycle(unittest.TestCase):
    def test_s7_disable_answers_four_questions_history_retained(self):
        """S7 lifecycle: disable names registered_by/removed_by/after/recovery."""
        state = source_lifecycle("disable")
        self.assertTrue(state.get("registered_by"))
        self.assertTrue(state.get("removed_by"))
        self.assertTrue(state.get("after_removal"))
        self.assertTrue(state.get("recovery"))
        self.assertIn("历史", state["after_removal"])

    def test_s7_enable_recovery_resumes_with_cursor(self):
        """S7 lifecycle: enable recovery incrementally catches up via cursor."""
        state = source_lifecycle("enable")
        self.assertIn("cursor", state["recovery"])


class TestS8Presentation(unittest.TestCase):
    def test_s8_expected_empty_is_neutral_without_error_word(self):
        """S8 presentation: no-data expectation is neutral, never red Error."""
        state = empty_state()
        self.assertEqual(state["tone"], "neutral")
        self.assertIn("暂无", state["text"])
        self.assertNotIn("Error", state["text"])

    def test_s8_real_ingest_fault_is_error_tone_with_reason(self):
        """S8 presentation: real ingest failure is error tone with reason text."""
        state = empty_state(error="ingest_failed")
        self.assertEqual(state["tone"], "error")
        self.assertIn("ingest_failed", state["text"])


if __name__ == "__main__":
    unittest.main()
