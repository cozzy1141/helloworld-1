#!/usr/bin/env python3
"""Fail-first wiring checks: dash must see codeg acp-transcripts in production.

Run: python3 deploy/test_dash_transcripts_wiring.py
Background: PLAN §2.1「dash 会话数按实际会话计数」— internal/dash/
session_reconcile.go already counts live sessions from CODEG_ACP_TRANSCRIPTS
(default ~/.local/share/codeg/acp-transcripts), but the `dash` service in
compose.control.yml neither mounts the transcripts directory nor sets
CODEG_ACP_TRANSCRIPTS, so production dash permanently shows No Data.
reconciler-owner already has the env + ro mount; dash must get the same
wiring, and containers.spec.json must stay in sync with compose.

Parsing is per-service (yaml.safe_load -> services["dash"]), never a
whole-file grep: reconciler-owner's mount/env must not make this pass.
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = ROOT / "deploy/docker/compose.control.yml"
SPEC = ROOT / "deploy/docker/containers.spec.json"

HOST_TRANSCRIPTS = "/home/collin/.local/share/codeg/acp-transcripts"
CONTAINER_TRANSCRIPTS = "/home/bridge/.local/share/codeg/acp-transcripts"


# dash and dash-tasks run the same `bridge dash` collector (same snapshot,
# entrypoint-dash-tasks.sh), so both need the transcripts wiring.
SERVICES = ("dash", "dash-tasks")


def _service(name: str) -> dict:
    with COMPOSE.open(encoding="utf-8") as f:
        compose = yaml.safe_load(f)
    svc = (compose.get("services") or {}).get(name)
    assert svc is not None, f"compose.control.yml must define the {name} service"
    return svc


def _parse_volume(entry: object) -> tuple[str, str, str] | None:
    """Return (host, container, mode) for a short-syntax bind mount, else None."""
    if isinstance(entry, dict):  # long syntax
        if entry.get("type", "bind") != "bind":
            return None
        mode = "ro" if entry.get("read_only") else "rw"
        return str(entry.get("source", "")), str(entry.get("target", "")), mode
    parts = str(entry).split(":")
    if len(parts) < 2:
        return None
    mode = "rw"
    if len(parts) >= 3 and parts[-1] in ("ro", "rw", "z", "Z", "ro,z", "rw,z", "ro,Z", "rw,Z"):
        mode = parts[-1].split(",")[0]
        parts = parts[:-1]
    return parts[0], ":".join(parts[1:]), mode


def _covering_ro_mount(volumes: list) -> str | None:
    """The ro bind mount that exposes HOST_TRANSCRIPTS at CONTAINER_TRANSCRIPTS.

    Accepts the exact transcripts dir or an ancestor mount (e.g. the whole
    codeg dir, as reconciler-owner does) as long as host/container suffixes
    line up so the transcripts path really lands at CONTAINER_TRANSCRIPTS.
    """
    for entry in volumes or []:
        parsed = _parse_volume(entry)
        if parsed is None:
            continue
        host, container, mode = parsed
        if mode != "ro":
            continue
        if container == CONTAINER_TRANSCRIPTS and host == HOST_TRANSCRIPTS:
            return str(entry)
        if CONTAINER_TRANSCRIPTS.startswith(container.rstrip("/") + "/"):
            suffix = CONTAINER_TRANSCRIPTS[len(container.rstrip("/")):]
            if host.rstrip("/") + suffix == HOST_TRANSCRIPTS:
                return str(entry)
    return None


def _env_default(value: object) -> str:
    """Resolve a compose env value to its literal/default path.

    Accepts a plain path or ${VAR:-/default/path} / ${VAR-/default/path}.
    """
    text = str(value).strip().strip('"').strip("'")
    m = re.fullmatch(r"\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}", text)
    return m.group(1) if m else text


class DashTranscriptsWiringTest(unittest.TestCase):
    def test_compose_dash_mounts_transcripts_read_only(self) -> None:
        for name in SERVICES:
            with self.subTest(service=name):
                svc = _service(name)
                mount = _covering_ro_mount(svc.get("volumes") or [])
                self.assertIsNotNone(
                    mount,
                    f"{name} service must ro-mount "
                    f"{HOST_TRANSCRIPTS} -> {CONTAINER_TRANSCRIPTS} "
                    f"(or an equivalent ro ancestor mount); volumes={svc.get('volumes')}",
                )

    def test_compose_dash_env_points_into_the_mount(self) -> None:
        for name in SERVICES:
            with self.subTest(service=name):
                svc = _service(name)
                env = svc.get("environment") or {}
                self.assertIn(
                    "CODEG_ACP_TRANSCRIPTS",
                    env,
                    f"{name} environment must set CODEG_ACP_TRANSCRIPTS; keys={sorted(env)}",
                )
                target = _env_default(env["CODEG_ACP_TRANSCRIPTS"])
                self.assertEqual(
                    target,
                    CONTAINER_TRANSCRIPTS,
                    "CODEG_ACP_TRANSCRIPTS must default to the mounted transcripts path",
                )
                mount = _covering_ro_mount(svc.get("volumes") or [])
                self.assertIsNotNone(
                    mount,
                    f"CODEG_ACP_TRANSCRIPTS={target} is not covered by any ro mount "
                    f"on {name}; volumes={svc.get('volumes')}",
                )

    def test_containers_spec_dash_matches_compose(self) -> None:
        spec = json.loads(SPEC.read_text(encoding="utf-8"))
        for name in SERVICES:
            with self.subTest(service=name):
                svc = _service(name)
                compose_mount = _covering_ro_mount(svc.get("volumes") or [])
                self.assertIsNotNone(
                    compose_mount, f"compose {name} transcripts mount missing (see above)"
                )
                compose_env = (svc.get("environment") or {}).get("CODEG_ACP_TRANSCRIPTS")
                self.assertIsNotNone(
                    compose_env, f"compose {name} CODEG_ACP_TRANSCRIPTS missing (see above)"
                )

                entry = (spec.get("services") or {}).get(name)
                self.assertIsNotNone(entry, f"containers.spec.json must have a {name} entry")
                definition = entry.get("definition") or {}

                self.assertIn(
                    compose_mount,
                    definition.get("volumes") or [],
                    f"spec {name} definition.volumes must carry the same transcripts mount as compose",
                )
                self.assertIn(
                    compose_mount,
                    entry.get("volumes") or [],
                    f"spec {name} volumes must carry the same transcripts mount as compose",
                )
                spec_env = (definition.get("environment") or {}).get("CODEG_ACP_TRANSCRIPTS")
                self.assertEqual(
                    spec_env,
                    compose_env,
                    f"spec {name} CODEG_ACP_TRANSCRIPTS must match compose exactly",
                )
                self.assertIn(
                    "CODEG_ACP_TRANSCRIPTS",
                    entry.get("environment_keys") or [],
                    f"spec {name} environment_keys must list CODEG_ACP_TRANSCRIPTS",
                )


if __name__ == "__main__":
    unittest.main()
