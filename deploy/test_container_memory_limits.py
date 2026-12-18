#!/usr/bin/python3
"""第二部署容器内存护栏静态校验。

Run: python3 deploy/test_container_memory_limits.py
"""
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

_HERE = Path(__file__).resolve().parent
_REPO = _HERE.parent

_CONTROL_LIMITS = {
    "relay": "BRIDGE_RELAY_MEM_LIMIT:-512m",
    "a2a-server": "BRIDGE_A2A_MEM_LIMIT:-1g",
    "dash": "BRIDGE_DASH_MEM_LIMIT:-512m",
    "dash-tasks": "BRIDGE_DASH_TASKS_MEM_LIMIT:-384m",
    "mcp-relay": "BRIDGE_MCP_RELAY_MEM_LIMIT:-2g",
    "mcp-bridge": "BRIDGE_MCP_BRIDGE_MEM_LIMIT:-128m",
    "transcript-sync": "BRIDGE_TRANSCRIPT_SYNC_MEM_LIMIT:-256m",
    "ui-proxy": "BRIDGE_UI_PROXY_MEM_LIMIT:-128m",
    "cred-broker": "BRIDGE_CRED_BROKER_MEM_LIMIT:-256m",
    "cred-lease": "BRIDGE_CRED_LEASE_MEM_LIMIT:-128m",
    "executor-link": "BRIDGE_EXECUTOR_LINK_MEM_LIMIT:-128m",
    "laneq-owner": "BRIDGE_LANE_OWNER_MEM_LIMIT:-256m",
}


def _load_yaml(rel):
    if yaml is None:
        raise unittest.SkipTest("PyYAML not installed")
    with open(_REPO / rel, encoding="utf-8") as f:
        return yaml.safe_load(f)


def _interp(expr):
    m = re.fullmatch(r"\$\{([A-Z0-9_]+):-([^}]+)\}", expr)
    if not m:
        raise AssertionError("unexpected interpolation: %r" % (expr,))
    return m.group(1), m.group(2)


class ComposeLimitsTest(unittest.TestCase):
    def test_compose_files_parse(self):
        for rel in ("deploy/docker/compose.control.yml",
                    "deploy/docker/compose.relay.yml",
                    "deploy/docker/compose.executor.yml"):
            doc = _load_yaml(rel)
            self.assertIsInstance(doc, dict, rel)
            self.assertIsInstance(doc.get("services"), dict, rel)

    def test_control_services_have_mem_limits(self):
        doc = _load_yaml("deploy/docker/compose.control.yml")
        services = doc["services"]
        self.assertEqual(set(services), set(_CONTROL_LIMITS))
        for name, spec in _CONTROL_LIMITS.items():
            expr = services[name].get("mem_limit")
            self.assertIsNotNone(expr, "%s 缺 mem_limit" % name)
            var, default = _interp(expr)
            self.assertEqual("%s:-%s" % (var, default), spec, name)

    def test_relay_compose_mem_limit(self):
        doc = _load_yaml("deploy/docker/compose.relay.yml")
        expr = doc["services"]["relay"].get("mem_limit")
        self.assertEqual(_interp(expr), ("BRIDGE_RELAY_MEM_LIMIT", "512m"))

    def test_executor_compose_defaults_unlimited(self):
        # 执行端动态准入：默认 0=unlimited，只能显式用 BRIDGE_MEM_LIMIT 开硬顶。
        doc = _load_yaml("deploy/docker/compose.executor.yml")
        expr = doc["services"]["executor"].get("mem_limit")
        self.assertEqual(_interp(expr), ("BRIDGE_MEM_LIMIT", "0"))

    def test_docs_list_all_override_vars_and_rollback(self):
        text = (_REPO / "docs" / "container-memory-limits.md").read_text(
            encoding="utf-8")
        self.assertIn("回滚", text)
        for spec in _CONTROL_LIMITS.values():
            var = spec.split(":", 1)[0]
            self.assertIn(var, text)


class SystemdLimitsTest(unittest.TestCase):
    def test_units_have_memory_guard(self):
        relay = (_REPO / "deploy/systemd/bridge-relay.service").read_text(
            encoding="utf-8")
        dash = (_REPO / "deploy/systemd/bridge-dash.service").read_text(
            encoding="utf-8")
        self.assertIn("MemoryAccounting=yes", relay)
        self.assertIn("MemoryHigh=384M", relay)
        self.assertIn("MemoryMax=512M", relay)
        self.assertIn("MemoryAccounting=yes", dash)
        self.assertIn("MemoryHigh=256M", dash)
        self.assertIn("MemoryMax=384M", dash)
        for name in ("bridge-laneq-sink.service", "bridge-laneq-owner.service"):
            laneq = (_REPO / "deploy/systemd" / name).read_text(encoding="utf-8")
            self.assertIn("MemoryAccounting=yes", laneq, name)
            self.assertIn("MemoryHigh=128M", laneq, name)
            self.assertIn("MemoryMax=256M", laneq, name)
        # 执行端保持动态容量：不写死 MemoryMax/MemoryHigh。
        runner = (_REPO / "deploy/systemd/bridge-runner-connect.service").read_text(
            encoding="utf-8")
        self.assertNotRegex(runner, r"(?m)^Memory(Max|High)=")

    def test_units_verify_with_systemd_analyze(self):
        exe = shutil.which("systemd-analyze")
        if not exe:
            self.skipTest("systemd-analyze not installed")
        for rel in ("deploy/systemd/bridge-relay.service",
                    "deploy/systemd/bridge-dash.service",
                    "deploy/systemd/bridge-laneq-sink.service",
                    "deploy/systemd/bridge-laneq-owner.service"):
            text = (_REPO / rel).read_text(encoding="utf-8")
            text = re.sub(r"(?m)^ExecStart=.*$", "ExecStart=/bin/true", text)
            with tempfile.TemporaryDirectory(prefix="unit-mem-") as tmp:
                unit = Path(tmp) / Path(rel).name
                unit.write_text(text, encoding="utf-8")
                proc = subprocess.run([exe, "verify", str(unit)],
                                      capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0,
                                 "%s verify 失败: %s" % (rel, proc.stderr))


class DockerRunScriptTest(unittest.TestCase):
    def test_run_control_docker_has_memory_flags(self):
        text = (_REPO / "deploy/docker/run-control-docker.sh").read_text(
            encoding="utf-8")
        self.assertIn('--memory "${BRIDGE_RELAY_MEM_LIMIT:-512m}"', text)
        self.assertIn('--memory "${BRIDGE_DASH_MEM_LIMIT:-512m}"', text)

    def test_shell_syntax(self):
        proc = subprocess.run(
            ["bash", "-n", str(_REPO / "deploy/docker/run-control-docker.sh")],
            capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
