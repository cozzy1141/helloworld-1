#!/usr/bin/env python3
"""Fail-first tests for slo_gate (PLAN §0:13 traffic SLO stop-dispatch gate)."""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from slo_gate import decide  # noqa: E402

BASE = {
    "eth_mib_per_min": [1.2, 2.0, 0.8],
    "broker_60m_bytes": 300_000,
    "month_bytes": 10_000_000_000,
    "month_quota_bytes": 100_000_000_000,
    "days_elapsed": 10,
    "days_in_month": 30,
}


def run(**overrides):
    payload = dict(BASE)
    payload.update(overrides)
    return decide(payload)


class SloGateTest(unittest.TestCase):
    def test_within_both_lines_allow(self) -> None:
        result, rc = run()
        self.assertEqual(result["decision"], "allow")
        self.assertEqual(rc, 0)

    def test_eth_over_line_stop_dispatch(self) -> None:
        result, rc = run(eth_mib_per_min=[5.0, 6.1])
        self.assertEqual(result["decision"], "stop_dispatch")
        self.assertEqual(rc, 1)
        self.assertIn("eth", result["reason"])

    def test_eth_sustained_uses_window_not_single_spike(self) -> None:
        # One spike in a longer window: mean below line -> no stop.
        result, rc = run(eth_mib_per_min=[9.0, 1.0, 1.0, 1.0])
        self.assertEqual(result["decision"], "allow")
        self.assertEqual(rc, 0)

    def test_broker_over_line_stop_dispatch(self) -> None:
        result, rc = run(broker_60m_bytes=1_000_000)
        self.assertEqual(result["decision"], "stop_dispatch")
        self.assertEqual(rc, 1)
        self.assertIn("broker", result["reason"])

    def test_month_forecast_over_quota_alert_not_stop(self) -> None:
        # 40GB in 10d -> forecast 120GB > 100GB quota: alert only.
        result, rc = run(month_bytes=40_000_000_000)
        self.assertEqual(result["decision"], "alert")
        self.assertEqual(rc, 2)

    def test_stop_beats_alert(self) -> None:
        result, rc = run(month_bytes=40_000_000_000, broker_60m_bytes=2_000_000)
        self.assertEqual(result["decision"], "stop_dispatch")
        self.assertEqual(rc, 1)

    def test_missing_samples_unknown_never_allow(self) -> None:
        for overrides in (
            {"eth_mib_per_min": []},
            {"eth_mib_per_min": None},
            {"broker_60m_bytes": None},
            {"month_bytes": None},
        ):
            result, rc = run(**overrides)
            self.assertEqual(result["decision"], "unknown", overrides)
            self.assertEqual(rc, 3, overrides)

    def test_missing_field_unknown(self) -> None:
        payload = dict(BASE)
        del payload["broker_60m_bytes"]
        result, rc = decide(payload)
        self.assertEqual(result["decision"], "unknown")
        self.assertEqual(rc, 3)

    def test_attribution_passthrough_into_log_row(self) -> None:
        attribution = {"top_session": "sess-123", "bytes_delta": 12345}
        result, _ = run(attribution=attribution)
        self.assertEqual(result["attribution"], attribution)
        for field in ("ts", "inputs", "thresholds", "decision", "reason"):
            self.assertIn(field, result)

    def test_cli_rc_and_json(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(HERE / "slo_gate.py")],
            input=json.dumps(dict(BASE, broker_60m_bytes=5_000_000)),
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(json.loads(proc.stdout)["decision"], "stop_dispatch")


if __name__ == "__main__":
    unittest.main()
