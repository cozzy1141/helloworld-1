#!/usr/bin/env python3
"""Fail-first tests for cred_bytes_report (PLAN §0:19 token-missing+bytes)."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

from cred_bytes_report import build_report

HERE = Path(__file__).resolve().parent


def row(**kw):
    base = {"op": "fetch", "bytes_out": 100, "session_id": "s1",
            "repo": "bridge", "ts": 1700000000, "deny_reason": None}
    base.update(kw)
    return base


class CredBytesReportTest(unittest.TestCase):
    def test_classification_counts(self):
        rows = [
            row(op="fetch"), row(op="push"),
            row(op="fetch", deny_reason="token-missing", bytes_out=0),
            row(op="", bytes_out=0),
            row(op=None, bytes_out=0),
        ]
        r = build_report(rows)
        self.assertEqual(r["counts"]["fetch"], 1)
        self.assertEqual(r["counts"]["push"], 1)
        self.assertEqual(r["counts"]["deny"], 1)
        self.assertEqual(r["counts"]["empty_op"], 2)
        self.assertEqual(r["total"], 5)

    def test_coverage_denominator_includes_deny(self):
        rows = [row(bytes_out=10), row(bytes_out=20),
                row(deny_reason="token-missing", bytes_out=0),
                row(op="", bytes_out=0)]
        r = build_report(rows)
        # 2 nonzero / 4 total (deny+empty in denominator), not 2/2
        self.assertAlmostEqual(r["bytes_coverage"], 0.5)

    def test_missing_bytes_counted_separately_and_in_denominator(self):
        rows = [row(bytes_out=10), row(bytes_out=None),
                {"op": "fetch", "session_id": "s2", "repo": "bridge"}]
        r = build_report(rows)
        self.assertEqual(r["missing_bytes_rows"], 2)
        self.assertAlmostEqual(r["bytes_coverage"], 1 / 3)

    def test_per_session_and_repo_aggregation_top(self):
        rows = [row(session_id="s1", repo="bridge", bytes_out=300),
                row(session_id="s1", repo="bridge", bytes_out=200),
                row(session_id="s2", repo="colab-lab", bytes_out=50),
                row(session_id=None, repo=None, bytes_out=999)]
        r = build_report(rows)
        self.assertEqual(r["per_session_top"][0], {"session_id": "s1", "bytes_out": 500})
        self.assertEqual(r["per_repo_top"][0], {"repo": "bridge", "bytes_out": 500})
        # unattributed bytes must be visible, not silently dropped
        self.assertEqual(r["unattributed_bytes"], 999)

    def test_token_missing_rate_alert(self):
        rows = [row(deny_reason="token-missing", bytes_out=0,
                    ts=1700000000 + i * 10) for i in range(150)]
        r = build_report(rows, token_missing_alert_per_hour=100)
        self.assertGreater(r["token_missing_per_hour"], 100)
        self.assertEqual(r["verdict"], "alert")

    def test_token_missing_rate_below_threshold_ok(self):
        rows = [row(deny_reason="token-missing", bytes_out=0,
                    ts=1700000000 + i * 3600) for i in range(5)]
        r = build_report(rows, token_missing_alert_per_hour=100)
        self.assertLessEqual(r["token_missing_per_hour"], 100)
        self.assertEqual(r["verdict"], "ok")

    def test_no_ts_rate_unknown_not_zero(self):
        rows = [row(deny_reason="token-missing", bytes_out=0, ts=None)]
        r = build_report(rows)
        self.assertEqual(r["token_missing_per_hour"], "UNKNOWN")
        self.assertEqual(r["verdict"], "unknown")

    def test_empty_input_unknown_not_zero_coverage(self):
        r = build_report([])
        self.assertEqual(r["bytes_coverage"], "UNKNOWN")
        self.assertEqual(r["verdict"], "unknown")
        self.assertEqual(r["total"], 0)

    def test_cli_json_and_rc(self):
        rows = [row(deny_reason="token-missing", bytes_out=0,
                    ts=1700000000 + i) for i in range(200)]
        p = subprocess.run(
            [sys.executable, str(HERE / "cred_bytes_report.py"),
             "--token-missing-alert-per-hour", "100"],
            input=json.dumps(rows), capture_output=True, text=True)
        self.assertEqual(p.returncode, 2, p.stderr)  # alert
        out = json.loads(p.stdout)
        self.assertEqual(out["verdict"], "alert")
        self.assertEqual(out["counts"]["deny"], 200)


if __name__ == "__main__":
    unittest.main()
