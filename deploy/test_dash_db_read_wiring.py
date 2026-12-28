#!/usr/bin/env python3
"""Guard: dash DB-read evidence wiring must reach every deploy surface.

PLAN §2.1 / E2: applied requires continuous shadow-ledger evidence, so
production dash must actually write the ledger and must be able to receive
named-residual allowlist + marker path overrides. All four launch surfaces
(compose, systemd unit, keepalive, run-control-docker) must pass
BRIDGE_DASH_DB_READ_SHADOW_LEDGER / _RESIDUAL_ALLOW / _MARKER through with
defaults under the bridge state dir, and containers.spec.json (consumed by
the deploy agent) must stay in sync with compose. ENABLE stays default 0:
flipping it is a deployment claim, not wiring.

Run: python3 deploy/test_dash_db_read_wiring.py
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = ROOT / "deploy/docker/compose.control.yml"
SPEC = ROOT / "deploy/docker/containers.spec.json"
SYSTEMD = ROOT / "deploy/systemd/bridge-dash.service"
KEEPALIVE = ROOT / "deploy/dash-keepalive.sh"
RUN_DOCKER = ROOT / "deploy/docker/run-control-docker.sh"
ENV_EXAMPLE = ROOT / "deploy/docker/control.env.example"

ENVS = (
    "BRIDGE_DASH_DB_READ_SHADOW_LEDGER",
    "BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW",
    "BRIDGE_DASH_DB_READ_MARKER",
)
CONTAINER_LEDGER = "/home/bridge/.local/state/bridge/dash-db-read-shadow.jsonl"
CONTAINER_MARKER = "/home/bridge/.local/state/bridge/dash-db-read-applied.json"


def _compose_dash_env() -> dict:
    with COMPOSE.open(encoding="utf-8") as f:
        compose = yaml.safe_load(f)
    svc = (compose.get("services") or {}).get("dash")
    assert svc is not None, "compose.control.yml must define the dash service"
    env = svc.get("environment") or {}
    if isinstance(env, list):  # KEY=VALUE list form
        env = dict(item.split("=", 1) for item in env if "=" in str(item))
    return {str(k): str(v) for k, v in env.items()}


class TestDashDBReadWiring(unittest.TestCase):
    def test_compose_passes_evidence_envs_with_state_defaults(self) -> None:
        env = _compose_dash_env()
        for name in ENVS:
            self.assertIn(name, env, f"compose dash missing {name}")
            self.assertIn("${" + name + ":-", env[name],
                          f"compose {name} must be operator-overridable: {env[name]}")
        self.assertIn(CONTAINER_LEDGER, env["BRIDGE_DASH_DB_READ_SHADOW_LEDGER"])
        self.assertIn(CONTAINER_MARKER, env["BRIDGE_DASH_DB_READ_MARKER"])
        # Residual allowlist defaults empty: diff must be 0 unless named.
        self.assertEqual(env["BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW"],
                         "${BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW:-}")
        # Enable switch remains default-off on this surface.
        self.assertEqual(env.get("BRIDGE_DASH_DB_READ_ENABLE"),
                         "${BRIDGE_DASH_DB_READ_ENABLE:-0}")

    def test_containers_spec_matches_compose(self) -> None:
        env = _compose_dash_env()
        spec = json.loads(SPEC.read_text(encoding="utf-8"))
        entry = (spec.get("services") or {}).get("dash")
        self.assertIsNotNone(entry, "containers.spec.json must have a dash entry")
        spec_env = (entry.get("definition") or {}).get("environment") or {}
        for name in ENVS:
            self.assertEqual(spec_env.get(name), env[name],
                             f"containers.spec.json {name} out of sync with compose")
            self.assertIn(name, entry.get("environment_keys") or [],
                          f"containers.spec.json environment_keys missing {name}")

    def test_systemd_unit_defaults(self) -> None:
        text = SYSTEMD.read_text(encoding="utf-8")
        self.assertIn(
            "Environment=BRIDGE_DASH_DB_READ_SHADOW_LEDGER="
            "%h/.local/state/bridge/dash-db-read-shadow.jsonl", text)
        self.assertIn(
            "Environment=BRIDGE_DASH_DB_READ_MARKER="
            "%h/.local/state/bridge/dash-db-read-applied.json", text)
        self.assertIn("Environment=BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW=", text)
        self.assertIn("Environment=BRIDGE_DASH_DB_READ_ENABLE=0", text)
        # dash.env (operator override) must come after the defaults.
        self.assertLess(text.index("BRIDGE_DASH_DB_READ_SHADOW_LEDGER"),
                        text.index("EnvironmentFile="))

    def test_keepalive_exports(self) -> None:
        text = KEEPALIVE.read_text(encoding="utf-8")
        for name in ENVS:
            self.assertIn(f'export {name}="${{{name}:-', text,
                          f"dash-keepalive.sh missing export {name}")
        self.assertIn(".local/state/bridge/dash-db-read-shadow.jsonl", text)
        self.assertIn(".local/state/bridge/dash-db-read-applied.json", text)
        self.assertIn('export BRIDGE_DASH_DB_READ_ENABLE="${BRIDGE_DASH_DB_READ_ENABLE:-0}"', text)

    def test_run_control_docker_passes_envs(self) -> None:
        text = RUN_DOCKER.read_text(encoding="utf-8")
        for name in ENVS:
            self.assertIn(f'-e {name}="${{{name}:-', text,
                          f"run-control-docker.sh missing -e {name}")
        self.assertIn(CONTAINER_LEDGER, text)
        self.assertIn(CONTAINER_MARKER, text)
        self.assertIn('-e BRIDGE_DASH_DB_READ_ENABLE="${BRIDGE_DASH_DB_READ_ENABLE:-0}"', text)

    def test_provider_status_mount_all_surfaces(self) -> None:
        # §2.1: health facts live in colab-lab provider-status; without the ro
        # mount the container view misses them and diff stays UNKNOWN/FAIL.
        mount = ("/home/collin/.local/state/colab-lab/provider-status:"
                 "/home/bridge/.local/state/colab-lab/provider-status:ro")
        self.assertIn(mount, COMPOSE.read_text(encoding="utf-8"),
                      "compose dash missing provider-status ro mount")
        spec = json.loads(SPEC.read_text(encoding="utf-8"))
        vols = ((spec.get("services") or {}).get("dash") or {}).get(
            "definition", {}).get("volumes") or []
        self.assertIn(mount, vols,
                      "containers.spec.json dash missing provider-status ro mount")
        self.assertIn(f"-v {mount}", RUN_DOCKER.read_text(encoding="utf-8"),
                      "run-control-docker.sh missing provider-status ro mount")

    def test_dash_tasks_cannot_clobber_shared_marker(self) -> None:
        # RCA 2026-12-28: dash-tasks runs the same `bridge dash` binary on
        # the shared state volume but without BRIDGE_DASH_DB_READ_* env, so
        # it resolved default_off + the shared marker path and overwrote
        # the authoritative dash marker every refresh. It must be pinned
        # to container-private marker/ledger paths with ENABLE hard 0
        # (not operator-overridable: arming it would create a second
        # marker writer and double-append the evidence ledger).
        with COMPOSE.open(encoding="utf-8") as f:
            compose = yaml.safe_load(f)
        svc = (compose.get("services") or {}).get("dash-tasks")
        self.assertIsNotNone(svc, "compose.control.yml must define dash-tasks")
        env = svc.get("environment") or {}
        if isinstance(env, list):
            env = dict(item.split("=", 1) for item in env if "=" in str(item))
        env = {str(k): str(v) for k, v in env.items()}
        self.assertEqual(env.get("BRIDGE_DASH_DB_READ_ENABLE"), "0")
        self.assertEqual(env.get("BRIDGE_DASH_DB_READ_MARKER"),
                         "/tmp/dash-db-read-applied.json")
        self.assertEqual(env.get("BRIDGE_DASH_DB_READ_SHADOW_LEDGER"),
                         "/tmp/dash-db-read-shadow.jsonl")
        spec = json.loads(SPEC.read_text(encoding="utf-8"))
        entry = (spec.get("services") or {}).get("dash-tasks")
        self.assertIsNotNone(entry, "containers.spec.json must have dash-tasks")
        spec_env = (entry.get("definition") or {}).get("environment") or {}
        for name in ("BRIDGE_DASH_DB_READ_ENABLE",
                     "BRIDGE_DASH_DB_READ_MARKER",
                     "BRIDGE_DASH_DB_READ_SHADOW_LEDGER"):
            self.assertEqual(spec_env.get(name), env[name],
                             f"containers.spec.json dash-tasks {name} out of sync")
            self.assertIn(name, entry.get("environment_keys") or [])
        # Host keepalive: an unarmed (ENABLE not truthy) fallback dash must
        # not write the shared marker either; armed keeps the shared path.
        text = KEEPALIVE.read_text(encoding="utf-8")
        self.assertIn("/tmp/bridge-dash-keepalive-applied.json", text)

    def test_env_example_documents_evidence_envs(self) -> None:
        text = ENV_EXAMPLE.read_text(encoding="utf-8")
        for name in ENVS:
            self.assertIn(name, text, f"control.env.example missing {name}")


if __name__ == "__main__":
    unittest.main()
