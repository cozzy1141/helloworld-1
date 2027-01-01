"""decouple-6-policy green tests (unittest).

change_kind=infra; required test types: integration / acceptance / regression.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from decouple_policy import judge_digest, judge_true_row  # noqa: E402


class TestJudgeDigest(unittest.TestCase):
    """S1/S2/S4: digest[:19] in image and both dash/relay running."""

    def test_s1_matching_digest_and_both_running(self):
        out = judge_digest(
            "sha256:a2170a75f405b4a2",
            "ghcr.io/x@sha256:a2170a75f405b4a2",
            "running",
            "running",
        )
        self.assertEqual(out, {"digest_running": True, "reason": ""})

    def test_s3_mismatched_digest_is_false_with_reason(self):
        out = judge_digest(
            "sha256:a2170a75f405b4a2",
            "ghcr.io/x@sha256:a13892b43b28e53c",
            "running",
            "running",
        )
        self.assertIs(out["digest_running"], False)
        self.assertIn("部署digest未在跑", out["reason"])

    def test_s2_empty_digest_does_not_crash_and_is_false(self):
        out = judge_digest("", "img", "running", "running")
        self.assertIs(out["digest_running"], False)

    def test_s2_truncated_image_is_false(self):
        out = judge_digest(
            "sha256:a2170a75f405b4a2",
            "ghcr.io/x@sha256:a217",
            "running",
            "running",
        )
        self.assertIs(out["digest_running"], False)

    def test_dash_or_relay_not_running_is_false(self):
        digest = "sha256:a2170a75f405b4a2"
        image = "ghcr.io/x@sha256:a2170a75f405b4a2"
        self.assertIs(
            judge_digest(digest, image, "exited", "running")["digest_running"],
            False,
        )
        self.assertIs(
            judge_digest(digest, image, "running", "restarting")["digest_running"],
            False,
        )


class TestJudgeTrueRow(unittest.TestCase):
    """S3/S5/S6: digest not running must FAIL despite keyword/ancestry hits."""

    def test_s3_s5_digest_not_running_is_fail_with_ssh_successor(self):
        out = judge_true_row(
            digest_running=False,
            keyword_hits=["bridge_pin_mode", "flag_audit"],
            ancestry_ok=True,
            page_fail=[],
        )
        self.assertEqual(out["verdict"], "FAIL")
        self.assertIn("ssh", out["successor"].lower())
        self.assertIn("部署digest未在跑", out["reason"])
        self.assertIs(out["digest_running"], False)

    def test_s1_digest_running_with_keywords_is_pass(self):
        out = judge_true_row(
            digest_running=True,
            keyword_hits=["bridge_pin_mode", "flag_audit"],
            ancestry_ok=True,
            page_fail=[],
        )
        self.assertEqual(out["verdict"], "PASS")

    def test_digest_running_without_keywords_is_unknown(self):
        out = judge_true_row(
            digest_running=True,
            keyword_hits=[],
            ancestry_ok=True,
            page_fail=[],
        )
        self.assertEqual(out["verdict"], "UNKNOWN")


class TestLifecycleAndPresentation(unittest.TestCase):
    """S7 lifecycle supersede/rollback and S8 no Error red text."""

    def test_s7_new_digest_supersedes_old_and_rollback_redeploys_old(self):
        old = "sha256:a2170a75f405b4a2"
        new = "sha256:b000000000000000"
        old_img = "ghcr.io/x@sha256:a2170a75f405b4a2"
        new_img = "ghcr.io/x@sha256:b000000000000000"
        self.assertIs(judge_digest(new, new_img, "running", "running")["digest_running"], True)
        out_old = judge_digest(old, new_img, "running", "running")
        self.assertIs(out_old["digest_running"], False)
        row_old = judge_true_row(
            digest_running=out_old["digest_running"],
            keyword_hits=["bridge_pin_mode", "flag_audit"],
            ancestry_ok=True,
            page_fail=[],
        )
        self.assertEqual(row_old["verdict"], "FAIL")
        self.assertIs(judge_digest(old, old_img, "running", "running")["digest_running"], True)

    def test_s8_keeper_row_surfaces_fail_reason_without_error_red_text(self):
        out = judge_true_row(
            digest_running=False,
            keyword_hits=["bridge_pin_mode", "flag_audit"],
            ancestry_ok=True,
            page_fail=[],
        )
        self.assertIs(out["digest_running"], False)
        self.assertEqual(out["verdict"], "FAIL")
        self.assertNotIn("Error", out["reason"])
        self.assertNotIn("Error", out["successor"])


if __name__ == "__main__":
    unittest.main()
