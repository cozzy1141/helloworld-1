#!/usr/bin/python3
"""Regression test: mcp-relay override is persisted in repo deployment defs.

Run:  python3 deploy/test_mcp_relay_override_persist.py
  or: python3 -m unittest discover -s deploy -p 'test_mcp_relay_override_persist.py'

Background (MCP-RELAY-OVERRIDE-PERSIST-20261216): lane_notify lives in
deploy/codeg-mcp-workspace.py, but production mcp-relay only had it because of
a manual single-file mount from deploy-overrides.  Rebuilding mcp-relay from
repo docs silently dropped lane_notify.  The fix bakes the repo aggregator into
the control image, points CODEG_MCP_BIN at it, pins
CODEG_MCP_RELAY_BLOCKED_TOOLS in compose, and adds an automated check
(deploy/check_mcp_relay_override.py; --live verifies container hash/tools).

This test exercises the static check and proves mutations are caught.
"""
import hashlib
import importlib.util
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_HERE = Path(__file__).resolve().parent
_REPO = _HERE.parent
_CHECK_PATH = _HERE / "check_mcp_relay_override.py"

_spec = importlib.util.spec_from_file_location("mcp_relay_override_check",
                                               _CHECK_PATH)
check = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check)

_FIXTURE_FILES = (
    "deploy/docker/Dockerfile",
    "deploy/docker/compose.control.yml",
    "deploy/docker/README.control-compose.md",
    "deploy/codeg-mcp-workspace.py",
    "deploy/codeg-mcp-relay.py",
)


class McpRelayOverridePersistTest(unittest.TestCase):
    def test_static_check_passes_on_repo(self):
        self.assertEqual([], check.static_errors(_REPO))

    def test_repo_aggregator_exposes_lane_notify(self):
        names = check._workspace_names(_HERE / "codeg-mcp-workspace.py")
        self.assertIn("lane_notify", names)

    def test_relay_default_blocked_excludes_lane_notify(self):
        blocked = check._relay_default_blocked(_HERE / "codeg-mcp-relay.py")
        self.assertEqual(blocked, set(check.EXPECTED_BLOCKED))
        self.assertNotIn("lane_notify", blocked)

    def test_docs_document_rebuild_and_live_check(self):
        readme = (_HERE / "docker" / "README.control-compose.md").read_text(
            encoding="utf-8")
        inbox = (_HERE.parent / "docs" / "lane-notify-inbox.md").read_text(
            encoding="utf-8")
        for text in (readme, inbox):
            self.assertIn("up -d --force-recreate mcp-relay", text)
            self.assertIn("deploy/check_mcp_relay_override.py --live", text)

    def _fixture(self):
        tmp = tempfile.TemporaryDirectory(prefix="mcp-relay-override-test-")
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for rel in _FIXTURE_FILES:
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(_REPO / rel, dst)
        return root

    def _mutate(self, rel, old, new):
        root = self._fixture()
        path = root / rel
        text = path.read_text(encoding="utf-8")
        self.assertIn(old, text)
        path.write_text(text.replace(old, new, 1), encoding="utf-8")
        errors = check.static_errors(root)
        self.assertNotEqual([], errors, "static check missed mutation in %s" % rel)
        return errors

    def test_mutation_missing_dockerfile_copy_is_detected(self):
        errors = self._mutate(
            "deploy/docker/Dockerfile",
            "COPY deploy/codeg-mcp-workspace.py /usr/local/bin/codeg-mcp-workspace\n",
            "")
        self.assertTrue(any("does not COPY" in e for e in errors), errors)

    def test_mutation_old_host_bin_path_is_detected(self):
        errors = self._mutate(
            "deploy/docker/compose.control.yml",
            "CODEG_MCP_BIN: /usr/local/bin/codeg-mcp-workspace",
            "CODEG_MCP_BIN: /home/collin/.local/bin/codeg-mcp-workspace")
        self.assertTrue(any("CODEG_MCP_BIN" in e for e in errors), errors)

    def test_mutation_old_single_file_mount_is_detected(self):
        errors = self._mutate(
            "deploy/docker/compose.control.yml",
            "      - /tmp:/tmp\n",
            "      - /tmp:/tmp\n"
            "      - /home/collin/.local/state/bridge/deploy-overrides/"
            "codeg-mcp-workspace.py:/home/collin/bridge/deploy/"
            "codeg-mcp-workspace.py:ro\n")
        self.assertTrue(any("still mounts host override" in e for e in errors),
                        errors)

    def test_mutation_missing_blocked_tools_pin_is_detected(self):
        errors = self._mutate(
            "deploy/docker/compose.control.yml",
            '      CODEG_MCP_RELAY_BLOCKED_TOOLS: "workspace_bash,workspace_sync,workspace_control_bash"\n',
            "")
        self.assertTrue(any("BLOCKED_TOOLS" in e for e in errors), errors)

    def test_mutation_blocking_lane_notify_is_detected(self):
        errors = self._mutate(
            "deploy/docker/compose.control.yml",
            'CODEG_MCP_RELAY_BLOCKED_TOOLS: "workspace_bash,workspace_sync,workspace_control_bash"',
            'CODEG_MCP_RELAY_BLOCKED_TOOLS: "workspace_bash,workspace_sync,workspace_control_bash,lane_notify"')
        self.assertTrue(any("lane_notify" in e for e in errors), errors)

    def test_mutation_removing_lane_notify_tool_is_detected(self):
        errors = self._mutate(
            "deploy/codeg-mcp-workspace.py",
            '"name": "lane_notify"',
            '"name": "lane_notify_removed"')
        self.assertTrue(any("lacks lane_notify" in e for e in errors), errors)

    def test_mutation_relay_default_blocking_lane_notify_is_detected(self):
        errors = self._mutate(
            "deploy/codeg-mcp-relay.py",
            '"workspace_bash,workspace_sync,workspace_control_bash"',
            '"workspace_bash,workspace_sync,workspace_control_bash,lane_notify"')
        self.assertTrue(any("BLOCKED_TOOLS" in e for e in errors), errors)

    def test_live_check_fails_closed_when_container_missing(self):
        # A nonexistent container must be a hard failure, never a silent pass.
        errors = check.live_errors("definitely-no-such-mcp-relay-container", _REPO)
        self.assertNotEqual([], errors)

    def _fake_live_run(self, container, sha256, tools, blocked, env_blocked=None,
                       extra_mounts=None):
        inspect_doc = [{
            "Config": {"Env": [
                "CODEG_MCP_BIN=" + check.BAKED_PATH,
                "CODEG_MCP_RELAY_BLOCKED_TOOLS=" + (
                    env_blocked if env_blocked is not None
                    else ",".join(check.EXPECTED_BLOCKED)),
            ]},
            "Mounts": [
                {"Source": "/tmp"},
                {"Source": "/usr/local/bin/codeg-mcp"},
                {"Source": "/home/collin/bridge"},
            ] + list(extra_mounts or []),
        }]
        probe = {
            "sha256": sha256,
            "workspace_tools": tools,
            "blocked_tools": blocked,
        }

        def fake_run(cmd, timeout=60):
            if cmd[:2] == ["docker", "inspect"]:
                return subprocess.CompletedProcess(cmd, 0, json.dumps(inspect_doc), "")
            if cmd[:2] == ["docker", "exec"]:
                return subprocess.CompletedProcess(cmd, 0, json.dumps(probe), "")
            return subprocess.CompletedProcess(cmd, 127, "", "unexpected cmd")

        with mock.patch.object(check, "_run", side_effect=fake_run):
            return check.live_errors(container, _REPO)

    def _repo_sha(self):
        return hashlib.sha256(
            (_HERE / "codeg-mcp-workspace.py").read_bytes()).hexdigest()

    def test_live_check_passes_with_baked_hash_and_lane_notify(self):
        errors = self._fake_live_run(
            "bridge-mcp-relay", self._repo_sha(),
            ["delegate_to_agent", "lane_notify"], list(check.EXPECTED_BLOCKED))
        self.assertEqual([], errors)

    def test_live_check_detects_stale_hash(self):
        errors = self._fake_live_run(
            "bridge-mcp-relay", "0" * 64,
            ["delegate_to_agent", "lane_notify"], list(check.EXPECTED_BLOCKED))
        self.assertTrue(any("sha256" in e for e in errors), errors)

    def test_live_check_detects_missing_lane_notify_tool(self):
        errors = self._fake_live_run(
            "bridge-mcp-relay", self._repo_sha(),
            ["delegate_to_agent"], list(check.EXPECTED_BLOCKED))
        self.assertTrue(any("lacks lane_notify" in e for e in errors), errors)

    def test_live_check_detects_override_mount(self):
        errors = self._fake_live_run(
            "bridge-mcp-relay", self._repo_sha(),
            ["delegate_to_agent", "lane_notify"], list(check.EXPECTED_BLOCKED),
            extra_mounts=[{"Source": "/home/collin/.local/state/bridge/"
                                     "deploy-overrides/codeg-mcp-workspace.py"}])
        self.assertTrue(any("still mounts host override" in e for e in errors),
                        errors)

    def test_live_check_detects_blocked_lane_notify(self):
        blocked = list(check.EXPECTED_BLOCKED) + ["lane_notify"]
        errors = self._fake_live_run(
            "bridge-mcp-relay", self._repo_sha(),
            ["delegate_to_agent", "lane_notify"], blocked,
            env_blocked=",".join(blocked))
        self.assertTrue(any("lane_notify" in e for e in errors), errors)


if __name__ == "__main__":
    unittest.main(verbosity=2)
