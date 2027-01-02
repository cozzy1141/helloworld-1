"""Red-phase tests for scripts/session_actions/pipeline_build_digest/pipeline_build_digest.py.

phase: red
change_kind: deploy
test_types: integration, acceptance, regression
required test types (deploy): integration / acceptance / regression
then_hash: 7aca2886489e46e16fe1f963e6c348772e041070388e405bbd0b95cb0b9f37a0
true_row_keywords: pipeline_build_digest

Scenarios (S1-S8) covered:
  S1 happy       : trunk-merge build event builds latest, cancels old running
                  builds, and records digest+head_sha into the deploy-state
                  persistent surface pipeline_build_digest.
  S2 boundary    : repeated event for the same head already registered in
                  state is a dedup no-op, not a rebuild.
  S3 error       : failed build records reason in state, returns
                  {"ok": False, "deploy": False} and never yields a
                  deployable digest.
  S4 wiring      : caller records digest then check_anchor matches
                  digest+head_sha; mismatched head does not match.
  S5 regression  : legacy state carrying only manual_digest is readable,
                  decide_build still makes a normal build decision.
  S6 behavior    : render_build_status text exposes digest and head_sha
                  literals so dash screenshot/text assertions can identify them.
  S7 lifecycle   : pruned pipeline_build_digest with retained head record
                  reports UNKNOWN (never 0); rebuilding recovers ok=True and
                  registered_by/pruned_by/recovery are visible in the record.
  S8 presentation: empty state renders neutral text without Error/red markers.

Then contract is frozen for green/blue; do not edit these assertions.
"""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

_IMPORT_ERROR = None
try:
    from pipeline_build_digest import (  # noqa: E402
        decide_build,
        record_digest,
        check_anchor,
        render_build_status,
    )
except Exception as exc:  # missing implementation module -> red
    _IMPORT_ERROR = exc
    decide_build = None
    record_digest = None
    check_anchor = None
    render_build_status = None

HEAD = "abc"
DIGEST = "sha256:d1"
REBUILT_DIGEST = "sha256:d2"


class PipelineBuildDigestTestBase(unittest.TestCase):
    def setUp(self):
        if _IMPORT_ERROR is not None:
            raise _IMPORT_ERROR


class TestS1HappyLatestOnlyAndDigestPersisted(PipelineBuildDigestTestBase):
    def test_s1_trunk_merge_builds_latest_and_cancels_old_running(self):
        result = decide_build(
            event={"head_sha": HEAD, "latest_only": True},
            running=[{"head_sha": "old"}],
        )
        self.assertIsInstance(result, dict)
        self.assertEqual(result.get("action"), "build")
        self.assertEqual(result.get("cancel"), ["old"])
        self.assertEqual(result.get("tag"), "latest")

    def test_s1_record_digest_lands_on_persistent_pipeline_build_digest(self):
        state = {}
        record_digest(
            state=state,
            head_sha=HEAD,
            digest=DIGEST,
        )
        record = state.get("pipeline_build_digest")
        self.assertIsInstance(
            record,
            dict,
            "state must hold pipeline_build_digest persistent record, got %r"
            % (state,),
        )
        self.assertEqual(record.get("head_sha"), HEAD)
        self.assertEqual(record.get("digest"), DIGEST)


class TestS2BoundarySameHeadDedupNoop(PipelineBuildDigestTestBase):
    def test_s2_same_head_already_registered_is_noop_not_rebuild(self):
        state = {}
        record_digest(state=state, head_sha=HEAD, digest=DIGEST)
        result = decide_build(
            event={"head_sha": HEAD, "latest_only": True},
            running=[],
            state=state,
        )
        self.assertIsInstance(result, dict)
        self.assertEqual(result.get("action"), "noop")


class TestS3ErrorBuildFailureStopsChain(PipelineBuildDigestTestBase):
    def test_s3_build_failure_records_reason_and_no_deployable_digest(self):
        state = {}
        result = record_digest(
            state,
            head_sha=HEAD,
            digest=None,
            error="build failed",
        )
        self.assertIsInstance(result, dict)
        self.assertIs(result.get("ok"), False)
        self.assertIs(result.get("deploy"), False)

        state_text = json.dumps(state, ensure_ascii=False, default=str)
        self.assertIn("build failed", state_text)
        record = state.get("pipeline_build_digest")
        if isinstance(record, dict):
            self.assertFalse(
                record.get("digest"),
                "failed build must not leave a deployable digest: %r" % (record,),
            )


class TestS4WiringAnchorMatch(PipelineBuildDigestTestBase):
    def test_s4_check_anchor_hits_matching_head_and_misses_other_head(self):
        state = {}
        record_digest(state=state, head_sha=HEAD, digest=DIGEST)

        hit = check_anchor(state, head_sha=HEAD)
        self.assertIsInstance(hit, dict)
        self.assertIs(hit.get("ok"), True)

        miss = check_anchor(state, head_sha="different-head")
        self.assertIsInstance(miss, dict)
        self.assertIs(miss.get("ok"), False)


class TestS5RegressionLegacyManualDigest(PipelineBuildDigestTestBase):
    def test_s5_legacy_manual_digest_state_reads_and_decides_normally(self):
        state = {"manual_digest": "sha256:legacy-manual"}
        result = decide_build(
            event={"head_sha": "newsha", "latest_only": True},
            running=[],
            state=state,
        )
        self.assertIsInstance(result, dict)
        self.assertEqual(result.get("action"), "build")
        self.assertEqual(result.get("tag"), "latest")


class TestS6BehaviorRenderIdentifiableDigestAndHead(PipelineBuildDigestTestBase):
    def test_s6_render_build_status_contains_digest_and_head_literals(self):
        state = {}
        record_digest(state=state, head_sha=HEAD, digest=DIGEST)
        text = render_build_status(state)
        self.assertIsInstance(text, str)
        self.assertTrue(text.strip())
        self.assertIn(DIGEST, text)
        self.assertIn(HEAD, text)


class TestS7LifecyclePruneUnknownAndRecovery(PipelineBuildDigestTestBase):
    def test_s7_prune_reports_unknown_never_zero_then_rebuild_recovers(self):
        state = {}
        record_digest(state=state, head_sha=HEAD, digest=DIGEST)
        initial_record = state.get("pipeline_build_digest")
        self.assertIsInstance(initial_record, dict)
        self.assertTrue(initial_record.get("registered_by"))

        # Simulate registry prune: digest record disappears, head record stays.
        state.pop("pipeline_build_digest", None)
        remaining_text = json.dumps(state, ensure_ascii=False, default=str)
        self.assertIn(
            HEAD,
            remaining_text,
            "prune fixture must retain head record after pipeline_build_digest removal",
        )

        missing = check_anchor(state, head_sha=HEAD)
        self.assertIsInstance(missing, dict)
        self.assertIs(missing.get("ok"), False)
        self.assertEqual(missing.get("status"), "UNKNOWN")
        self.assertNotEqual(missing.get("digest"), 0)
        self.assertNotEqual(missing.get("digest"), "0")

        # Rebuild/register digest again -> anchor recovers and lifecycle
        # questions are visible in the persistent record.
        record_digest(state=state, head_sha=HEAD, digest=REBUILT_DIGEST)
        recovered = check_anchor(state, head_sha=HEAD)
        self.assertIs(recovered.get("ok"), True)

        rebuilt_record = state.get("pipeline_build_digest")
        self.assertIsInstance(rebuilt_record, dict)
        self.assertEqual(rebuilt_record.get("head_sha"), HEAD)
        self.assertEqual(rebuilt_record.get("digest"), REBUILT_DIGEST)
        for field in ("registered_by", "pruned_by", "recovery"):
            self.assertIn(
                field,
                rebuilt_record,
                "lifecycle field %s missing from record: %r"
                % (field, rebuilt_record),
            )
            self.assertTrue(
                rebuilt_record.get(field),
                "lifecycle field %s must be non-empty: %r"
                % (field, rebuilt_record),
            )


class TestS8PresentationNeutralEmptyState(PipelineBuildDigestTestBase):
    def test_s8_empty_state_render_is_neutral_no_error_red(self):
        text = render_build_status({})
        self.assertIsInstance(text, str)
        self.assertTrue(text.strip())
        self.assertIn("暂无", text)
        self.assertNotIn("Error", text)
        self.assertNotRegex(text, r"(?i)\berror\b")
        self.assertNotIn("\x1b[31m", text)


if __name__ == "__main__":
    unittest.main()
