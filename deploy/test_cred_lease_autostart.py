#!/usr/bin/env python3
"""Fail-first acceptance: an absent cred-lease must be auto-created.

cred-broker and cred-lease are both profile-gated first-enable services.  Once
the broker container exists, leaving the renewal watcher absent means the lease
is never renewed; the old switch silently logged ``skipped`` unless the operator
remembered ``--include-missing``.  This test drives the real ``run_switch`` with
a fake docker binary and asserts the watcher is started, while the documented
escape switch keeps the old opt-in behaviour.

Run: python3 deploy/test_cred_lease_autostart.py
"""

from __future__ import annotations

import os
import stat
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "deploy"))

import deploy_chain.switch as sw  # noqa: E402
from deploy_chain.common import Checks, SERVICE_CONTAINERS  # noqa: E402

COMPOSE = ROOT / "deploy/docker/compose.control.yml"


def _write_exec(path: Path, body: str) -> None:
    path.write_text("#!/bin/bash\n" + body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


class CredLeaseAutostartTest(unittest.TestCase):
    def _run_switch(self, *, absent: set[str]):
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            bindir = tmp / "bin"
            bindir.mkdir()
            docker_log = tmp / "docker.log"
            _write_exec(bindir / "docker", f'printf "%s\\n" "$*" >> "{docker_log}"\n')
            control_env = tmp / "control.env"
            control_env.write_text("BRIDGE_CONTROL_IMAGE=bridge-control:old\n", encoding="utf-8")
            relay_env = tmp / "relay.env"
            relay_env.write_text("RELAY_TOKEN=synthetic\n", encoding="utf-8")
            services = list(sw.DEFAULT_SWITCH_ORDER)
            snapshot = {
                "files": [],
                "switch_order": services,
                "containers": {
                    SERVICE_CONTAINERS[s]: {"exists": s not in absent}
                    for s in services
                },
            }
            args = types.SimpleNamespace(
                repo_root=str(ROOT),
                compose=str(COMPOSE),
                control_env=str(control_env),
                relay_env=str(relay_env),
                relay_mode="auto",
                broker_config=None,
                executors_dir=None,
                allow_mcp_override_drop=False,
                min_free_gb=0.0,
                candidate="6e16c990f561f366b89eff60513c6ed94fa47a55",
                registry="ghcr.io",
                owner="stickland1101",
                images="control,relay,executor",
                no_latest_check=True,
                allow_version_mismatch=False,
                docker_smoke=False,
                services=None,
                include_missing=False,
                max_live=-1,
                drain_timeout=1,
                dash_url="http://127.0.0.1:8765",
                health_timeout=1,
                probe_timeout=1,
                snapshot=str(tmp / "snapshot.json"),
                execute=True,
                yes=True,
                timeout=1,
                rollback_on_fail=True,
                json=True,
                no_state=True,
                state_dir=str(tmp / "state"),
            )
            env = {"PATH": str(bindir) + os.pathsep + os.environ.get("PATH", "")}
            with mock.patch.dict(os.environ, env, clear=False), \
                    mock.patch.object(sw, "preflight_checks", return_value=(Checks(), {})), \
                    mock.patch.object(sw, "image_smoke_checks", return_value=(Checks(), {})), \
                    mock.patch.object(sw, "drain_check", return_value=(True, "skip")), \
                    mock.patch.object(sw, "collect_snapshot", return_value=snapshot), \
                    mock.patch.object(sw, "wait_health", return_value="healthy"), \
                    mock.patch.object(sw, "service_probe", return_value=(True, "ok")), \
                    mock.patch.object(sw, "which", return_value=str(bindir / "docker")):
                rc = sw.run_switch(args)
            ops = docker_log.read_text(encoding="utf-8").splitlines()
            ups = [line for line in ops if " up " in f" {line} "]
            return rc, ups

    def test_absent_cred_lease_is_auto_created_when_broker_exists(self) -> None:
        rc, ups = self._run_switch(absent={"cred-lease"})
        self.assertEqual(rc, 0)
        self.assertTrue(
            any(" cred-lease" in line for line in ups),
            f"absent cred-lease must be auto-created once broker exists; ups={ups}",
        )

    def test_escape_switch_keeps_cred_lease_opt_in(self) -> None:
        with mock.patch.dict(os.environ, {"BRIDGE_CRED_LEASE_AUTOSTART": "0"}):
            rc, ups = self._run_switch(absent={"cred-lease"})
        self.assertEqual(rc, 0)
        self.assertFalse(
            any(" cred-lease" in line for line in ups),
            f"BRIDGE_CRED_LEASE_AUTOSTART=0 must keep the old opt-in; ups={ups}",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
