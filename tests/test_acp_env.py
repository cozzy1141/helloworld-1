#!/usr/bin/env python3
"""acp_env.py：凭证库 -> acp-remote 0600 env 文件。"""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import acp_env  # noqa: E402
import cred  # noqa: E402


class AcpEnvTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault_path = self.base / "vault.json"
        self.key_path = self.base / "master.key"
        self.vault = cred.Vault.init(path=self.vault_path, key_path=self.key_path)
        self.out = self.base / "acp-remote.env"

    def tearDown(self):
        self._tmp.cleanup()

    def render(self, payload, *extra):
        self.vault.put("bridge/acp-remote", payload)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = acp_env.main(
                [
                    "render",
                    "--entry",
                    "bridge/acp-remote",
                    "--out",
                    str(self.out),
                    "--vault",
                    str(self.vault_path),
                    "--key-file",
                    str(self.key_path),
                    *extra,
                ]
            )
        return rc, buf.getvalue()

    def test_render_is_0600_and_does_not_print_secrets(self):
        rc, out = self.render(
            {
                "ANTHROPIC_AUTH_TOKEN": "sk-secret-value",
                "ANTHROPIC_BASE_URL": "https://example.invalid",
            }
        )
        self.assertEqual(rc, 0)
        self.assertNotIn("sk-secret-value", out)
        self.assertEqual(self.out.stat().st_mode & 0o777, 0o600)
        body = self.out.read_text()
        self.assertIn("export ANTHROPIC_AUTH_TOKEN='sk-secret-value'", body)
        self.assertIn("export ANTHROPIC_BASE_URL='https://example.invalid'", body)
        self.assertNotIn(self.base.as_posix() + "/vault", body)

    def test_env_wrapper_payload(self):
        rc, _ = self.render({"env": {"TOKEN": "a'b c"}, "note": "x"})
        self.assertEqual(rc, 0)
        body = self.out.read_text()
        self.assertIn("export TOKEN='a'\\''b c'", body)

    def test_dry_run_does_not_write(self):
        rc, out = self.render({"A": "1"}, "--dry-run")
        self.assertEqual(rc, 0)
        self.assertIn("keys: A", out)
        self.assertFalse(self.out.exists())

    def test_bad_key_and_newline_rejected(self):
        with self.assertRaises(SystemExit):
            acp_env.extract_env({"BAD-NAME": "x"})
        with self.assertRaises(SystemExit):
            acp_env.extract_env({"A": "x\ny"})
        with self.assertRaises(SystemExit):
            acp_env.extract_env(["not", "a", "dict"])

    def test_static_dispatch_switches_pass_through_and_token_never_renders(self):
        switches = {
            "BRIDGE_CRED_DISPATCH": "on",
            "BRIDGE_CRED_DISPATCH_MODE": "lease",
            "BRIDGE_CRED_CAPABILITY_ONLY": "on",
            "BRIDGE_CRED_ADMIN_SOCKET": "/home/collin/.local/state/bridge/cred-broker/admin.sock",
            "BRIDGE_CRED_URL": "https://cred.invalid/v1/cred",
            "BRIDGE_CRED_DECLARATION_FILE": "/home/collin/.config/bridge/lease-dispatch.json",
            "BRIDGE_CRED_LEASE_TOKEN_FILE": "/home/collin/.local/state/bridge/cred-broker/lease.token",
            "BRIDGE_CRED_LEASE_END": "on",
        }
        source = dict(switches)
        source["BRIDGE_CRED_TOKEN"] = "cbt_must-never-be-rendered-0001"
        with mock.patch.dict(os.environ, source, clear=False):
            rc, out = self.render({"ANTHROPIC_BASE_URL": "https://example.invalid"})
        self.assertEqual(rc, 0)
        body = self.out.read_text()
        self.assertIn("export ANTHROPIC_BASE_URL='https://example.invalid'", body)
        for key, value in switches.items():
            self.assertIn(f"export {key}='{value}'", body)
        self.assertNotIn("BRIDGE_CRED_TOKEN", body)
        self.assertNotIn("cbt_must-never-be-rendered-0001", body)
        self.assertNotIn("cbt_must-never-be-rendered-0001", out)

    def test_render_never_emits_token_from_source_or_payload(self):
        body = acp_env.render(
            {"A": "1", "BRIDGE_CRED_TOKEN": "cbt_payload-token-0002"},
            source={"BRIDGE_CRED_TOKEN": "cbt_source-token-0003"},
        ).decode()
        self.assertIn("export A='1'", body)
        self.assertNotIn("BRIDGE_CRED_TOKEN", body)
        self.assertNotIn("cbt_payload-token-0002", body)
        self.assertNotIn("cbt_source-token-0003", body)

    def test_static_source_wins_over_payload_for_dispatch_switches(self):
        body = acp_env.render(
            {"BRIDGE_CRED_DISPATCH": "off"},
            source={"BRIDGE_CRED_DISPATCH": "on"},
        ).decode()
        self.assertIn("export BRIDGE_CRED_DISPATCH='on'", body)
        self.assertNotIn("export BRIDGE_CRED_DISPATCH='off'", body)

    def test_missing_entry_is_error(self):
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            rc = acp_env.main(
                [
                    "render",
                    "--entry",
                    "missing",
                    "--out",
                    str(self.out),
                    "--vault",
                    str(self.vault_path),
                    "--key-file",
                    str(self.key_path),
                ]
            )
        self.assertEqual(rc, 1)
        self.assertIn("missing", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
