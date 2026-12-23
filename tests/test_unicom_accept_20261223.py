#!/usr/bin/env python3
"""unicom_accept.py：只读验收的 PASS/BLOCKED/UNKNOWN 口径。"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import unicom_accept as ua  # noqa: E402


class _Relay(BaseHTTPRequestHandler):
    payload: dict = {"os": "windows", "ok": True}
    code = 200

    def do_GET(self):  # noqa: N802 - http.server 约定
        body = json.dumps(self.payload).encode()
        self.send_response(self.code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):  # 静默测试日志
        pass


class UnicomAcceptTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.servers: list[ThreadingHTTPServer] = []

    def tearDown(self):
        for srv in self.servers:
            srv.shutdown()
            srv.server_close()
        self._tmp.cleanup()

    # ---- helpers -------------------------------------------------------
    def write(self, name: str, doc) -> str:
        p = self.base / name
        if isinstance(doc, (dict, list)):
            p.write_text(json.dumps(doc))
        else:
            p.write_text(str(doc))
        return str(p)

    def token(self, mode: int = 0o600, data: bytes = b"secret-token-value") -> str:
        p = self.base / "unicom.token"
        p.write_bytes(data)
        p.chmod(mode)
        return str(p)

    def spec(self, name: str, args: list[str]) -> str:
        return self.write(
            name,
            {
                "name": name,
                "spec": {"binary": {"windows-x86_64": {"cmd": "acp-remote", "args": args}}},
            },
        )

    def backends(self, *, roots_key: str = "unicom", entry_roots: bool = False, extra=None) -> str:
        entry = {
            "name": "unicom",
            "url": "http://127.0.0.1:19024",
            "kind": "resident",
            "priority": 200,
            "session": True,
            "exec": True,
            "max_concurrent": 4,
            "token_file": str(self.base / "unicom.token"),
        }
        if entry_roots:
            entry["allowed_roots"] = [r"C:\work"]
        if extra:
            entry.update(extra)
        return self.write(
            "backends.json",
            {
                "version": 1,
                "backends": [entry],
                "allowed_roots": {roots_key: [r"C:\work", r"C:\Windows\Temp"]},
            },
        )

    def relay(self, payload: dict, code: int = 200) -> str:
        handler = type("Handler", (_Relay,), {"payload": payload, "code": code})
        srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.servers.append(srv)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{srv.server_port}/v1/health"

    def status(self, checks, name: str) -> str:
        return next(c.status for c in checks if c.name == name)

    # ---- backends ------------------------------------------------------
    def test_backends_valid_top_level(self):
        checks = ua.check_backends(self.backends())
        self.assertEqual(self.status(checks, "backends.allowed-roots"), ua.PASS)
        self.assertEqual(self.status(checks, "backends.fields"), ua.PASS)

    def test_backends_entry_level_roots_rejected(self):
        checks = ua.check_backends(self.backends(entry_roots=True))
        self.assertEqual(self.status(checks, "backends.allowed-roots"), ua.BLOCKED)

    def test_backends_top_level_key_mismatch(self):
        checks = ua.check_backends(self.backends(roots_key="unicom-win"))
        self.assertEqual(self.status(checks, "backends.allowed-roots"), ua.BLOCKED)

    def test_backends_alias_conflict(self):
        doc = json.loads(Path(self.backends()).read_text())
        doc["backends"].append({**doc["backends"][0], "name": "unicom-win"})
        checks = ua.check_backends(self.write("conflict.json", doc))
        self.assertEqual(self.status(checks, "backends.unicom-entry"), ua.BLOCKED)

    # ---- token ---------------------------------------------------------
    def test_token_never_read_and_mode_enforced(self):
        good = ua.check_token_file(self.token())
        self.assertEqual(good.status, ua.PASS)
        self.assertNotIn("secret-token-value", good.detail)
        self.assertEqual(ua.check_token_file(self.token(mode=0o644)).status, ua.BLOCKED)
        self.assertEqual(
            ua.check_token_file(self.token(data=b"x" * (ua.TOKEN_MAX_SIZE + 1))).status,
            ua.BLOCKED,
        )

    # ---- sched ---------------------------------------------------------
    def test_sched_unicom_alias_rejected(self):
        path = self.write("sched.json", {"routing": {"order": ["agent", "unicom"]}})
        self.assertEqual(ua.check_sched(path).status, ua.BLOCKED)

    def test_sched_clean(self):
        path = self.write("sched.json", {"routing": {"order": ["colab", "kaggle"]}})
        self.assertEqual(ua.check_sched(path).status, ua.PASS)

    # ---- specs ---------------------------------------------------------
    def test_probe_spec_ok_and_fallback_rejected(self):
        ok = ua.check_spec(self.spec("ok.json", ["-backend", "unicom-win"]), label="p", expect="unicom")
        self.assertEqual(ok.status, ua.PASS)
        bad = ua.check_spec(
            self.spec("bad.json", ["-backend", "unicom-win", "-fallback"]),
            label="p",
            expect="unicom",
        )
        self.assertEqual(bad.status, ua.BLOCKED)

    def test_remote_pin(self):
        colab = ua.check_spec(
            self.spec("pin.json", ["-backend", "colab"]), label="r", expect="colab"
        )
        self.assertEqual(colab.status, ua.PASS)
        auto = ua.check_spec(
            self.spec("auto.json", ["-backend", "auto"]), label="r", expect="colab"
        )
        self.assertEqual(auto.status, ua.BLOCKED)

    # ---- relay ---------------------------------------------------------
    def test_relay_windows_pass_linux_blocked(self):
        self.assertEqual(ua.check_relay_health(self.relay({"os": "windows", "ok": True})).status, ua.PASS)
        self.assertEqual(ua.check_relay_health(self.relay({"os": "linux"})).status, ua.BLOCKED)

    def test_relay_unreachable_unknown(self):
        self.assertEqual(
            ua.check_relay_health("http://127.0.0.1:1/v1/health", timeout=0.5).status,
            ua.UNKNOWN,
        )

    # ---- evidence ------------------------------------------------------
    def test_evidence_fixture_rejected_and_real_marker(self):
        fixture = self.write("fixture.txt", "TRUE-CANARY-PASS ... fixture=1\n")
        self.assertEqual(ua.check_evidence(fixture).status, ua.BLOCKED)
        real = self.write("real.txt", "TRUE-CANARY-PASS os=windows backend=unicom\n")
        self.assertEqual(ua.check_evidence(real).status, ua.PASS)

    # ---- CLI -----------------------------------------------------------
    def _cli(self, *args):
        return subprocess.run(
            [sys.executable, str(ROOT / "harness" / "unicom_accept.py"), *args],
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_cli_no_args_is_unknown_not_pass(self):
        proc = self._cli()
        self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
        self.assertIn("UNICOM-ACCEPTANCE-UNKNOWN", proc.stdout)
        self.assertNotIn("UNICOM-ACCEPTANCE-PASS", proc.stdout)

    def test_cli_all_config_and_relay_still_unknown_without_real_evidence(self):
        proc = self._cli(
            "--backends", self.backends(),
            "--token-file", self.token(),
            "--sched", self.write("s.json", {"routing": {"order": ["colab"]}}),
            "--probe-spec", self.spec("p.json", ["-backend", "unicom"]),
            "--remote-spec", self.spec("r.json", ["-backend", "colab"]),
            "--relay-health-url", self.relay({"os": "windows", "ok": True}),
        )
        self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
        self.assertIn("real_canary=UNKNOWN", proc.stdout)

    def test_cli_pass_only_with_real_marker_evidence(self):
        nginx = self.write(
            "site.conf", "# codeg-ui-sdk-preflight-patch\nsub_filter 'x' 'y';\n"
        )
        proc = self._cli(
            "--backends", self.backends(),
            "--token-file", self.token(),
            "--sched", self.write("s.json", {"routing": {"order": ["colab"]}}),
            "--probe-spec", self.spec("p.json", ["-backend", "unicom"]),
            "--remote-spec", self.spec("r.json", ["-backend", "colab"]),
            "--nginx-site", nginx,
            "--relay-health-url", self.relay({"os": "windows", "ok": True}),
            "--evidence", self.write("e.txt", "TRUE-CANARY-PASS os=windows\n"),
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("UNICOM-ACCEPTANCE-PASS", proc.stdout)


if __name__ == "__main__":
    unittest.main()
