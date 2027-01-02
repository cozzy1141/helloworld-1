#!/usr/bin/env python3
"""dash-broker-memory-opt red tests (S1/S2/S4 compose env + Go defaults).

then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c
Run: python3 deploy/test_dash_broker_memory_opt.py
"""
import re
import unittest
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

_HERE = Path(__file__).resolve().parent
_REPO = _HERE.parent


def _load_yaml(rel):
    if yaml is None:
        raise unittest.SkipTest("PyYAML not installed")
    with open(_REPO / rel, encoding="utf-8") as f:
        return yaml.safe_load(f)


def _interp(expr):
    m = re.fullmatch(r"\$\{([A-Z0-9_]+):-([^}]+)\}", str(expr or ""))
    if not m:
        raise AssertionError("unexpected interpolation: %r" % (expr,))
    return m.group(1), m.group(2)


def _go_sources(rel):
    files = sorted((_REPO / rel).glob("*.go"))
    return "\n".join(p.read_text(encoding="utf-8") for p in files)


class DashBrokerMemOptComposeTest(unittest.TestCase):
    def test_control_compose_dash_broker_env_defaults(self):
        doc = _load_yaml("deploy/docker/compose.control.yml")
        services = doc["services"]
        for service, limit in (
            ("dash", "96MiB"),
            ("dash-tasks", "96MiB"),
            ("cred-broker", "64MiB"),
        ):
            env = services[service].get("environment") or {}
            self.assertIsInstance(env, dict, service)
            self.assertIn("GOMEMLIMIT", env, service)
            self.assertIn("GOGC", env, service)
            _, limit_default = _interp(env["GOMEMLIMIT"])
            _, gogc_default = _interp(env["GOGC"])
            self.assertEqual(limit_default, limit, service)
            self.assertEqual(gogc_default, "50", service)

    def test_minimal_broker_compose_env_defaults(self):
        doc = _load_yaml("deploy/docker-compose.yml")
        env = doc["services"]["broker"].get("environment") or {}
        self.assertIsInstance(env, dict)
        _, limit_default = _interp(env["GOMEMLIMIT"])
        _, gogc_default = _interp(env["GOGC"])
        self.assertEqual(limit_default, "64MiB")
        self.assertEqual(gogc_default, "50")

    def test_go_defaults_match_compose_defaults(self):
        dash_src = _go_sources("cmd/bridge")
        broker_src = _go_sources("cmd/cred-broker")
        self.assertRegex(dash_src, r'MemoryLimit\s*:\s*"96MiB"')
        self.assertRegex(dash_src, r'GCPercent\s*:\s*50')
        self.assertRegex(broker_src, r'MemoryLimit\s*:\s*"64MiB"')
        self.assertRegex(broker_src, r'GCPercent\s*:\s*50')

    def test_rollback_contract_documented_in_compose_and_memtune(self):
        control = (_REPO / "deploy/docker/compose.control.yml").read_text(encoding="utf-8")
        minimal = (_REPO / "deploy/docker-compose.yml").read_text(encoding="utf-8")
        for text in (control, minimal):
            self.assertIn("GOMEMLIMIT=off", text)
            self.assertIn("GOGC=100", text)
        memtune = _go_sources("internal/memtune")
        self.assertIn("memtune", memtune.lower())


if __name__ == "__main__":
    unittest.main(verbosity=2)
