#!/usr/bin/env python3
import unittest
from artifact_sha_gate import evaluate, RC_PASS, RC_FAIL, RC_WARN, RC_UNKNOWN

A = "a" * 64
B = "b" * 64
NOW = 1_800_000_000


def row(**kw):
    base = {"artifact": "pi-acp-pkg", "embedded_sha": A, "expected_sha": A,
            "source": "manifest", "override": False}
    base.update(kw)
    return base


class TestArtifactShaGate(unittest.TestCase):
    def test_all_match_pass(self):
        r = evaluate([row(), row(artifact="x")], now=NOW)
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], RC_PASS)

    def test_mismatch_no_override_fail(self):
        r = evaluate([row(embedded_sha=B)], now=NOW)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["rc"], RC_FAIL)
        self.assertEqual(len(r["failures"]), 1)

    def test_mismatch_with_valid_override_warn(self):
        r = evaluate([row(embedded_sha=B, override=True,
                          override_reason="kaggle sha 对齐旧版",
                          override_expiry=NOW + 3600)], now=NOW)
        self.assertEqual(r["verdict"], "WARN")
        self.assertEqual(r["rc"], RC_WARN)
        self.assertEqual(len(r["warnings"]), 1)

    def test_expired_override_fail(self):
        r = evaluate([row(embedded_sha=B, override=True,
                          override_reason="x", override_expiry=NOW - 1)], now=NOW)
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["rc"], RC_FAIL)

    def test_override_missing_reason_or_expiry_fail(self):
        for kw in ({"override": True},
                   {"override": True, "override_reason": "x"},
                   {"override": True, "override_expiry": NOW + 60}):
            r = evaluate([row(embedded_sha=B, **kw)], now=NOW)
            self.assertEqual(r["verdict"], "FAIL", kw)

    def test_bad_sha_format_unknown(self):
        for bad in ("xyz", "a" * 63, "g" * 64, "", None, 123):
            r = evaluate([row(embedded_sha=bad)], now=NOW)
            self.assertEqual(r["verdict"], "UNKNOWN", bad)
            self.assertEqual(r["rc"], RC_UNKNOWN)

    def test_missing_field_unknown(self):
        r = evaluate([{"artifact": "x"}], now=NOW)
        self.assertEqual(r["verdict"], "UNKNOWN")

    def test_empty_unknown(self):
        r = evaluate([], now=NOW)
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], RC_UNKNOWN)

    def test_fail_beats_warn_and_unknown(self):
        r = evaluate([
            row(embedded_sha=B),  # FAIL
            row(artifact="y", embedded_sha=B, override=True,
                override_reason="x", override_expiry=NOW + 60),  # WARN
            row(artifact="z", embedded_sha="bad"),  # UNKNOWN
        ], now=NOW)
        self.assertEqual(r["verdict"], "FAIL")

    def test_unknown_beats_warn(self):
        r = evaluate([
            row(embedded_sha=B, override=True, override_reason="x",
                override_expiry=NOW + 60),
            row(artifact="z", embedded_sha="bad"),
        ], now=NOW)
        self.assertEqual(r["verdict"], "UNKNOWN")

    def test_uppercase_sha_normalized(self):
        r = evaluate([row(embedded_sha=A.upper())], now=NOW)
        self.assertEqual(r["verdict"], "PASS")


if __name__ == "__main__":
    unittest.main()
