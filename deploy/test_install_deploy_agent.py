#!/usr/bin/env python3
"""Idempotent install/rollback tests for deploy/systemd/install-deploy-agent.sh.

Run: python3 deploy/test_install_deploy_agent.py
"""

from __future__ import annotations

import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "deploy" / "systemd" / "install-deploy-agent.sh"
UNIT_SRC = ROOT / "deploy" / "systemd" / "bridge-deploy-agent.service"


class InstallDeployAgentTest(unittest.TestCase):
    def run_installer(self, home: Path, *args: str):
        env = os.environ.copy()
        env["HOME"] = str(home)
        return subprocess.run(
            ["bash", str(SCRIPT), "--no-systemctl", *args],
            capture_output=True, text=True, env=env, timeout=30,
        )

    def test_cold_start_install_silent_rerun_and_status(self):
        with tempfile.TemporaryDirectory(prefix="deploy-agent-install-") as td:
            home = Path(td) / "empty-home"
            home.mkdir()
            unit = home / ".config/systemd/user/bridge-deploy-agent.service"
            envfile = home / ".config/bridge/deploy-agent.env"

            dry = self.run_installer(home, "--dry-run")
            self.assertEqual(dry.returncode, 0, dry.stderr)
            self.assertIn("would install", dry.stdout)
            self.assertFalse(unit.exists(), "dry-run must not write unit")
            self.assertFalse(envfile.exists(), "dry-run must not write env")

            missing = self.run_installer(home, "--status")
            self.assertEqual(missing.returncode, 1, missing.stdout + missing.stderr)

            first = self.run_installer(home, "--install")
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertTrue(unit.is_file())
            self.assertTrue(envfile.is_file())
            self.assertEqual(stat.S_IMODE(envfile.stat().st_mode), 0o600)
            text = unit.read_text(encoding="utf-8")
            self.assertIn("ExecStart=/usr/bin/python3", text)
            self.assertIn("deploy_agent.py serve", text)
            self.assertIn("Environment=PIPELINE_ENABLED=0", text)
            self.assertIn("Environment=BRIDGE_DEPLOY_AGENT_AUTO_CLAIM=0", text)
            self.assertIn("WantedBy=default.target", text)
            self.assertIn("Managed by deploy/systemd/install-deploy-agent.sh", text)
            self.assertEqual(first.stdout.strip(), "", "fresh install should be quiet")
            self.assertIn("PIPELINE_ENABLED=0", envfile.read_text(encoding="utf-8"))

            before_unit = unit.read_bytes()
            before_env = envfile.read_bytes()
            second = self.run_installer(home, "--install")
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(second.stdout, "", "already-installed rerun must be silent")
            self.assertEqual(unit.read_bytes(), before_unit)
            self.assertEqual(envfile.read_bytes(), before_env)

            status = self.run_installer(home, "--status")
            self.assertEqual(status.returncode, 0, status.stdout)
            self.assertIn("installed:", status.stdout)

            check = self.run_installer(home, "--check")
            self.assertEqual(check.returncode, 0, check.stdout + check.stderr)

            uninstall = self.run_installer(home, "--uninstall")
            self.assertEqual(uninstall.returncode, 0, uninstall.stderr)
            self.assertFalse(unit.exists())
            self.assertTrue(envfile.exists(), "uninstall keeps operator env unless --purge-env")
            purge = self.run_installer(home, "--purge-env")
            self.assertEqual(purge.returncode, 0, purge.stderr)

    def test_broken_and_conflicting_files_error_without_overwrite(self):
        with tempfile.TemporaryDirectory(prefix="deploy-agent-conflict-") as td:
            home = Path(td) / "home"
            unit = home / ".config/systemd/user/bridge-deploy-agent.service"
            envfile = home / ".config/bridge/deploy-agent.env"
            unit.parent.mkdir(parents=True)
            unit.write_text("[Service]\nExecStart=/bin/false\n", encoding="utf-8")
            before = unit.read_bytes()
            proc = self.run_installer(home, "--install")
            self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
            self.assertIn("拒绝覆盖", proc.stderr)
            self.assertEqual(unit.read_bytes(), before, "conflicting unit must not be overwritten")
            self.assertFalse(envfile.exists())

            # Also verify an existing managed-but-different (broken/outdated)
            # unit is refused instead of being silently replaced.
            unit.write_text(
                "# Managed by deploy/systemd/install-deploy-agent.sh\n[Service]\nExecStart=/bin/true\n",
                encoding="utf-8",
            )
            broken = unit.read_bytes()
            proc = self.run_installer(home, "--install")
            self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
            self.assertEqual(unit.read_bytes(), broken)

            # Foreign unit is refused on uninstall too.
            proc = self.run_installer(home, "--uninstall")
            self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
            self.assertEqual(unit.read_bytes(), broken)

    def test_existing_insecure_env_permissions_conflict(self):
        with tempfile.TemporaryDirectory(prefix="deploy-agent-envperm-") as td:
            home = Path(td) / "home"
            envfile = home / ".config/bridge/deploy-agent.env"
            envfile.parent.mkdir(parents=True)
            envfile.write_text("PIPELINE_ENABLED=0\n", encoding="utf-8")
            envfile.chmod(0o644)
            proc = self.run_installer(home, "--install")
            self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
            self.assertIn("0600", proc.stderr)
            self.assertEqual(stat.S_IMODE(envfile.stat().st_mode), 0o644)
            self.assertFalse((home / ".config/systemd/user/bridge-deploy-agent.service").exists())

    def test_unit_source_is_real_serve_entry(self):
        text = UNIT_SRC.read_text(encoding="utf-8")
        self.assertIn("deploy_agent.py serve", text)
        self.assertNotIn("--help", text)
        self.assertNotIn("version", text.split("ExecStart=", 1)[1].splitlines()[0])


if __name__ == "__main__":
    unittest.main(verbosity=2)
