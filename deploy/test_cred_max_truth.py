#!/usr/bin/env python3
"""Fail-first acceptance for the deploy cred-window gate.

The gate used to trust ``BRIDGE_CRED_EXPIRES`` / ``BRIDGE_CRED_MAX_EXPIRES`` from
an env snapshot.  A snapshot can be older than the live lease, so a stale MAX
can refuse a deploy that the broker would still allow (or, worse, accept one
the broker would already deny).  The broker's read-only
``/v1/capability/self`` is the truth; the env file is only a fallback.

Run: python3 deploy/test_cred_max_truth.py
"""

from __future__ import annotations

import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
DEPLOY_DIR = ROOT / "deploy"
if str(DEPLOY_DIR) not in sys.path:
    sys.path.insert(0, str(DEPLOY_DIR))

import deploy_agent as da  # noqa: E402
from test_deploy_agent import create_db, make_args, make_spec  # noqa: E402

SYNTHETIC_TOKEN = "cbt_syntheticTOKEN0123456789abcdef"


class _Handler(BaseHTTPRequestHandler):
    payload: dict = {}
    requests: list = []

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        self.requests.append((self.path, self.headers.get("Authorization", "")))
        if self.path != "/v1/capability/self":
            self.send_error(404)
            return
        body = json.dumps(self.payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args) -> None:
        pass


class CredMaxTruthGateTest(unittest.TestCase):
    def setUp(self) -> None:
        _Handler.payload = {}
        _Handler.requests = []
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def _gate(self, cred_env: dict, **overrides):
        import tempfile

        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        tmp = Path(td.name)
        spec = make_spec(tmp, names=("cred-broker",))
        db = tmp / "bridge.db"
        create_db(db)
        conn = da.db_connect(str(db))
        self.addCleanup(conn.close)
        args = make_args(
            tmp, Path(spec["_path"]), min_free_mb=0, min_mem_mb=0,
            min_cred_expires_min=15, min_cred_max_remaining_min=30, **overrides,
        )
        state = da.load_state(conn)
        with mock.patch.object(da, "disk_free_mb", return_value=5000), \
                mock.patch.object(da, "read_mem_available_mb", return_value=4096):
            return da.check_gates(args, tmp / "state", cred_env, conn, state, persist=False)

    def _broker(self, expires_min: float, max_min: float) -> dict:
        now = da.now_epoch()
        iso = lambda ts: da.datetime.fromtimestamp(ts, da.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        return {"expires_at": iso(now + expires_min * 60), "max_expires_at": iso(now + max_min * 60),
                "renew_count": 0, "status": "active"}

    def test_stale_env_is_corrected_by_live_broker_max(self) -> None:
        """RED on the old gate: env is already past, broker still has 2h."""
        now = da.now_epoch()
        iso = lambda ts: da.datetime.fromtimestamp(ts, da.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        _Handler.payload = self._broker(60, 120)
        reasons, details = self._gate({
            "BRIDGE_CRED_URL": self.url,
            "BRIDGE_CRED_TOKEN": SYNTHETIC_TOKEN,
            "BRIDGE_CRED_EXPIRES": iso(now - 120),
            "BRIDGE_CRED_MAX_EXPIRES": iso(now - 60),
        })
        self.assertEqual(reasons, [], f"stale env must not refuse a live lease: {details.get('cred')}")
        self.assertEqual(details["cred"]["status"], "PASS")
        self.assertEqual(details["cred"]["source"], "broker")

    def test_broker_earlier_max_wins_over_optimistic_env(self) -> None:
        """RED on the old gate: env says 2h, broker says only 10m are left."""
        now = da.now_epoch()
        iso = lambda ts: da.datetime.fromtimestamp(ts, da.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        _Handler.payload = self._broker(8, 10)
        reasons, details = self._gate({
            "BRIDGE_CRED_URL": self.url,
            "BRIDGE_CRED_TOKEN": SYNTHETIC_TOKEN,
            "BRIDGE_CRED_EXPIRES": iso(now + 3600),
            "BRIDGE_CRED_MAX_EXPIRES": iso(now + 7200),
        })
        self.assertTrue(any("cred window too close" in r for r in reasons),
                        f"broker MAX must win over env: {details.get('cred')}")
        self.assertEqual(details["cred"]["status"], "REFUSED")

    def test_escape_switch_env_source_skips_broker(self) -> None:
        now = da.now_epoch()
        iso = lambda ts: da.datetime.fromtimestamp(ts, da.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        _Handler.payload = self._broker(8, 10)
        reasons, details = self._gate({
            "BRIDGE_CRED_URL": self.url,
            "BRIDGE_CRED_TOKEN": SYNTHETIC_TOKEN,
            "BRIDGE_CRED_EXPIRES": iso(now + 3600),
            "BRIDGE_CRED_MAX_EXPIRES": iso(now + 7200),
        }, cred_window_source="env")
        self.assertEqual(reasons, [])
        self.assertEqual(details["cred"]["source"], "env")
        self.assertEqual(_Handler.requests, [], "escape switch must not call the broker")

    def test_token_never_appears_in_details(self) -> None:
        _Handler.payload = self._broker(60, 120)
        _reasons, details = self._gate({
            "BRIDGE_CRED_URL": self.url,
            "BRIDGE_CRED_TOKEN": SYNTHETIC_TOKEN,
        })
        self.assertNotIn(SYNTHETIC_TOKEN, json.dumps(details, default=str))


if __name__ == "__main__":
    unittest.main(verbosity=2)
