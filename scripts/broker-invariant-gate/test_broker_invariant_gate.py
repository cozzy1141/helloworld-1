#!/usr/bin/env python3
"""Tests for broker_invariant_gate (PLAN §0:12 broker packfile invariant).

Run: python3 -m unittest test_broker_invariant_gate -v
"""

import json
import subprocess
import sys
import unittest
from pathlib import Path

from broker_invariant_gate import evaluate

HERE = Path(__file__).resolve().parent


def ev(op="fetch", via_broker=True, pack_bytes=0, session_id="s1",
       repo="bridge", ts="2026-12-25T04:25:00+08:00"):
    return {"op": op, "via_broker": via_broker, "pack_bytes": pack_bytes,
            "session_id": session_id, "repo": repo, "ts": ts}


class BrokerInvariantGateTest(unittest.TestCase):
    def test_fetch_pack_via_broker_fails(self):
        r = evaluate({"events": [ev(pack_bytes=12345)]})
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["rc"], 1)
        self.assertEqual(r["fetch_pack_via_broker_events"], 1)
        self.assertEqual(r["fetch_pack_via_broker_bytes"], 12345)

    def test_fetch_no_pack_via_broker_passes(self):
        r = evaluate({"events": [ev(pack_bytes=0), ev(op="push", pack_bytes=0)]})
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], 0)

    def test_push_pack_via_broker_is_residual_not_fail(self):
        r = evaluate({"events": [ev(op="push", pack_bytes=999),
                                 ev(op="push", pack_bytes=1)]})
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], 0)
        self.assertEqual(r["known_residual_events"], 2)
        self.assertEqual(r["residual_bytes"], 1000)

    def test_direct_pack_not_counted(self):
        r = evaluate({"events": [ev(via_broker=False, pack_bytes=55555),
                                 ev(op="push", via_broker=False, pack_bytes=7)]})
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], 0)
        self.assertEqual(r["fetch_pack_via_broker_bytes"], 0)
        self.assertEqual(r["residual_bytes"], 0)
        self.assertEqual(r["direct_pack_bytes"], 55562)

    def test_empty_input_unknown(self):
        for payload in ({"events": []}, {}, {"events": None}):
            r = evaluate(payload)
            self.assertEqual(r["verdict"], "UNKNOWN", payload)
            self.assertEqual(r["rc"], 3, payload)

    def test_missing_fields_unknown_not_zero(self):
        bad = ev()
        del bad["pack_bytes"]
        r = evaluate({"events": [ev(pack_bytes=0), bad]})
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)
        self.assertEqual(r["malformed_events"], 1)

    def test_unknown_op_unknown(self):
        r = evaluate({"events": [ev(op="ls-remote", pack_bytes=10)]})
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)

    def test_combined_takes_strictest(self):
        # invariant PASS + SLO stop -> FAIL rc1
        r = evaluate({"events": [ev(pack_bytes=0)], "slo_decision": "stop_dispatch"})
        self.assertEqual(r["verdict"], "FAIL")
        self.assertEqual(r["rc"], 1)
        self.assertEqual(r["slo_decision"], "stop_dispatch")
        # invariant FAIL + SLO allow -> FAIL rc1
        r = evaluate({"events": [ev(pack_bytes=10)], "slo_decision": "allow"})
        self.assertEqual(r["rc"], 1)
        # invariant PASS + SLO alert -> ALERT rc2
        r = evaluate({"events": [ev(pack_bytes=0)], "slo_decision": "alert"})
        self.assertEqual(r["verdict"], "ALERT")
        self.assertEqual(r["rc"], 2)
        # invariant PASS + SLO unknown -> UNKNOWN rc3 (never allow on missing)
        r = evaluate({"events": [ev(pack_bytes=0)], "slo_decision": "unknown"})
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)
        # invariant FAIL beats SLO unknown (rc1 strictest)
        r = evaluate({"events": [ev(pack_bytes=10)], "slo_decision": "unknown"})
        self.assertEqual(r["rc"], 1)
        # both pass -> PASS rc0
        r = evaluate({"events": [ev(pack_bytes=0)], "slo_decision": "allow"})
        self.assertEqual(r["verdict"], "PASS")
        self.assertEqual(r["rc"], 0)

    def test_bad_slo_decision_unknown(self):
        r = evaluate({"events": [ev(pack_bytes=0)], "slo_decision": "bogus"})
        self.assertEqual(r["verdict"], "UNKNOWN")
        self.assertEqual(r["rc"], 3)

    def test_cli_rc_and_json(self):
        payload = json.dumps({"events": [ev(pack_bytes=42)]})
        p = subprocess.run([sys.executable, str(HERE / "broker_invariant_gate.py")],
                           input=payload, capture_output=True, text=True)
        self.assertEqual(p.returncode, 1)
        out = json.loads(p.stdout)
        self.assertEqual(out["verdict"], "FAIL")
        self.assertEqual(out["fetch_pack_via_broker_bytes"], 42)


if __name__ == "__main__":
    unittest.main()
