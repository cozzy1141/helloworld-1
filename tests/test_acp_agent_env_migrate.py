#!/usr/bin/env python3
"""acp_agent_env_migrate.py：custom-agent spec 密钥迁移。"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import acp_agent_env_migrate as mig  # noqa: E402
import cred  # noqa: E402


class MigrateTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.vault_path = self.base / "vault.json"
        self.key_path = self.base / "master.key"
        self.vault = cred.Vault.init(path=self.vault_path, key_path=self.key_path)
        self.env_out = self.base / "acp-remote.env"
        self.spec = self.base / "custom-agent-claude.json"
        self.spec.write_text(
            json.dumps(
                {
                    "name": "Claude Remote",
                    "spec": {
                        "binary": {
                            "linux-x86_64": {
                                "cmd": "./acp-remote",
                                "args": ["-backend", "colab", "-set", "HOME=/tmp"],
                                "env": {
                                    "ANTHROPIC_AUTH_TOKEN": "sk-secret",
                                    "ANTHROPIC_BASE_URL": "https://example.invalid",
                                    "HOME": "/tmp",
                                    "NODE_OPTIONS": "--max-old-space-size=128",
                                },
                            }
                        }
                    },
                }
            )
        )

    def tearDown(self):
        self._tmp.cleanup()

    def run_migrate(self, *extra):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = mig.main(
                [
                    "--spec",
                    str(self.spec),
                    "--entry",
                    "bridge/acp-remote",
                    "--env-out",
                    str(self.env_out),
                    "--vault",
                    str(self.vault_path),
                    "--key-file",
                    str(self.key_path),
                    *extra,
                ]
            )
        return rc, buf.getvalue()

    def test_dry_run_writes_nothing(self):
        rc, out = self.run_migrate("--json")
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["specs"])
        self.assertNotIn("sk-secret", out)
        self.assertFalse(self.env_out.exists())
        self.assertFalse(self.spec.with_suffix(".json.migrated.json").exists())
        self.assertEqual(self.vault.names(), [], "dry-run 不应写 vault")

    def test_apply_moves_secrets_without_touching_original(self):
        rc, out = self.run_migrate("--apply")
        self.assertEqual(rc, 0, out)
        stored = self.vault.get("bridge/acp-remote")["env"]
        self.assertEqual(stored["ANTHROPIC_AUTH_TOKEN"], "sk-secret")
        self.assertEqual(self.env_out.stat().st_mode & 0o777, 0o600)
        self.assertIn("sk-secret", self.env_out.read_text())

        migrated = json.loads(self.spec.with_suffix(".json.migrated.json").read_text())
        env = migrated["spec"]["binary"]["linux-x86_64"]["env"]
        self.assertNotIn("ANTHROPIC_AUTH_TOKEN", env)
        self.assertEqual(env["HOME"], "/tmp")
        self.assertEqual(env["ACP_REMOTE_ENV_FILE"], str(self.env_out))
        # 原 spec 未被覆盖。
        self.assertIn("sk-secret", self.spec.read_text())

    def test_in_place_creates_backup(self):
        rc, _ = self.run_migrate("--apply", "--in-place")
        self.assertEqual(rc, 0)
        self.assertNotIn("sk-secret", self.spec.read_text())
        self.assertIn("sk-secret", self.spec.with_suffix(".json.bak").read_text())

    def test_conflict_requires_force(self):
        second = self.base / "custom-agent-other.json"
        second.write_text(
            json.dumps(
                {
                    "spec": {
                        "binary": {
                            "linux-x86_64": {
                                "env": {
                                    "ANTHROPIC_AUTH_TOKEN": "different",
                                }
                            }
                        }
                    },
                }
            )
        )
        buf = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(buf):
            rc = mig.main(
                [
                    "--spec",
                    str(self.spec),
                    "--spec",
                    str(second),
                    "--env-out",
                    str(self.env_out),
                    "--vault",
                    str(self.vault_path),
                    "--key-file",
                    str(self.key_path),
                    "--apply",
                ]
            )
        self.assertEqual(rc, 1)
        self.assertIn("冲突", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
