#!/usr/bin/env python3
"""Fail-first wiring check: cred-lease must wait for cred-broker healthy.

Run: python3 deploy/test_cred_lease_broker_healthy_wiring.py
Background: PLAN §0「部署竞态根治」— cred-lease started before broker
admin.sock existed and went Restarting; the workaround was a script-side
`sleep 25` after broker start, never landed in-repo. cred-broker already
has a healthcheck (127.0.0.1:18996/healthz); cred-lease must depend on it
with condition: service_healthy instead of a bare depends_on (which only
waits for container start, not readiness). containers.spec.json must stay
in sync with compose.

Parsing is per-service (yaml.safe_load), never a whole-file grep: another
service's service_healthy must not make this pass.
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = ROOT / "deploy/docker/compose.control.yml"
SPEC = ROOT / "deploy/docker/containers.spec.json"


def _service(name: str) -> dict:
    with COMPOSE.open(encoding="utf-8") as f:
        compose = yaml.safe_load(f)
    svc = (compose.get("services") or {}).get(name)
    assert svc is not None, f"compose.control.yml must define the {name} service"
    return svc


class CredLeaseBrokerHealthyWiringTest(unittest.TestCase):
    def test_broker_has_healthcheck_to_depend_on(self) -> None:
        broker = _service("cred-broker")
        hc = broker.get("healthcheck") or {}
        self.assertTrue(
            hc.get("test"),
            "cred-broker must define a healthcheck for cred-lease to wait on",
        )

    def test_cred_lease_waits_for_broker_healthy(self) -> None:
        lease = _service("cred-lease")
        deps = lease.get("depends_on")
        self.assertIsInstance(
            deps,
            dict,
            "cred-lease depends_on must use long syntax with a condition; "
            f"bare list only waits for start, got {deps!r}",
        )
        broker_dep = (deps or {}).get("cred-broker") or {}
        self.assertEqual(
            broker_dep.get("condition"),
            "service_healthy",
            "cred-lease must wait for cred-broker service_healthy "
            "(admin.sock readiness), not just container start",
        )

    def test_containers_spec_matches_compose(self) -> None:
        spec = json.loads(SPEC.read_text(encoding="utf-8"))
        entry = (spec.get("services") or {}).get("cred-lease")
        self.assertIsNotNone(entry, "containers.spec.json must have a cred-lease entry")
        definition = entry.get("definition") or {}
        deps = definition.get("depends_on")
        # Generator may drop depends_on; if present it must carry the condition.
        if deps is not None:
            broker_dep = (deps or {}).get("cred-broker") or {}
            self.assertEqual(
                broker_dep.get("condition"),
                "service_healthy",
                "spec cred-lease depends_on must match compose condition",
            )


if __name__ == "__main__":
    unittest.main()
