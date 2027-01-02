#!/usr/bin/env python3
"""Generate the declarative container spec from compose.control.yml.

The runtime deploy agent consumes ``deploy/docker/containers.spec.json`` and
never clones old containers.  This generator is the one place that translates
the Compose file into declarative per-container records and a stable
per-container hash.  Secret *values* are never copied: env_file entries stay
path references and environment entries keep Compose interpolation expressions.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_COMPOSE = ROOT / "deploy" / "docker" / "compose.control.yml"
DEFAULT_OUT = ROOT / "deploy" / "docker" / "containers.spec.json"
MIN_AGENT_VERSION = "0.1.0"
# Image split (image-slim P2 + pi-only): a2a-server needs node for pi-acp
# and stays on the full control image; every other service runs control-slim.
FULL_IMAGE_REPO = "ghcr.io/cozzy1141/helloworld-bridge-control"
SLIM_IMAGE_REPO = "ghcr.io/cozzy1141/helloworld-bridge-control-slim"
FULL_IMAGE_SERVICES = frozenset({"a2a-server"})


def image_repo_for(service: str) -> str:
    return FULL_IMAGE_REPO if service in FULL_IMAGE_SERVICES else SLIM_IMAGE_REPO

# Runtime ordering is declarative data consumed by the agent; it is not a
# hardcoded length/10-list check.  Profile-gated services are ordered last.
ORDER = [
    "cred-broker", "cred-lease", "relay", "mcp-relay", "mcp-bridge",
    "dash", "dash-tasks", "ui-proxy", "a2a-server", "executor-link",
    "transcript-sync", "reconciler-owner", "laneq-owner",
]

UNKNOWN = [
    {"field": "runtime.resolved_control_env_values",
     "reason": "control.env/shell overrides are host-local; spec stores Compose expressions and resolves them at deploy time without printing values"},
    {"field": "env_files.content_keys",
     "reason": "env_file content is a host 0600 secret file; spec records only the path reference, never keys/values"},
    {"field": "image.digest",
     "reason": "immutable registry digest is resolved by pull/image-inspect at deploy time"},
    {"field": "acpbin.targets",
     "reason": "codeg acp-binaries cache targets are discovered at deploy time by sync-acp-remote-from-image.py"},
    {"field": "host.bind_source_contents",
     "reason": "bind mount source paths are declared, but host file contents/permissions are runtime state"},
    {"field": "runtime.container_health",
     "reason": "Up/health/RestartCount/port probes are observed after deployment"},
    {"field": "compose.profile_activation",
     "reason": "whether profile-gated services are running on a host is observed from live containers; cold start uses default_order"},
]


def normalize(value):
    if isinstance(value, dict):
        return {str(k): normalize(v) for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))}
    if isinstance(value, list):
        return [normalize(v) for v in value]
    if value is None:
        return ""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return str(value)
    return value


def normalize_volumes(volumes):
    out = []
    for item in volumes or []:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, dict):
            rec = {k: normalize(v) for k, v in item.items() if k not in ("bind", "volume", "tmpfs")}
            for sub in ("bind", "volume", "tmpfs"):
                if sub in item:
                    rec[sub] = normalize(item[sub])
            out.append(rec)
    return out


def runtime_definition(service: dict) -> dict:
    # build/VERSION is an image construction input, not container runtime state.
    # depends_on is runtime ordering data: deploy-agent waits on
    # condition: service_healthy, so the spec must carry it.
    skip = {"build", "profiles", "container_name"}
    out = {}
    for key in sorted(service):
        if key in skip:
            continue
        value = service[key]
        if key == "volumes":
            value = normalize_volumes(value)
        else:
            value = normalize(value)
        out[key] = value
    return out


def container_hash(definition: dict) -> str:
    raw = json.dumps(definition, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def build_spec(compose_path: Path) -> dict:
    doc = yaml.safe_load(compose_path.read_text(encoding="utf-8"))
    services = doc.get("services") or {}
    entries = {}
    default_order = []
    for name in sorted(services, key=lambda n: (ORDER.index(n) if n in ORDER else 999, n)):
        svc = services[name]
        definition = runtime_definition(svc)
        profiles = list(svc.get("profiles") or [])
        enabled = not profiles
        if enabled:
            default_order.append(name)
        env_files = svc.get("env_file") or []
        if isinstance(env_files, str):
            env_files = [env_files]
        env = normalize(svc.get("environment") or {})
        entries[name] = {
            "service": name,
            "container_name": svc.get("container_name") or f"bridge-{name}",
            "image_repo": image_repo_for(name),
            "profiles": profiles,
            "default_enabled": enabled,
            "env_files": [str(x) for x in env_files],
            "environment_keys": sorted(env.keys()),
            "volumes": normalize_volumes(svc.get("volumes") or []),
            "definition": definition,
            "container_hash": container_hash(definition),
        }
    # Declarative order includes every spec service; default_order is the
    # profile-less cold-start set (10 today, derived from compose profiles).
    order = [n for n in ORDER if n in entries]
    order += [n for n in sorted(entries) if n not in order]
    return {
        "schema": 1,
        "source": "deploy/docker/compose.control.yml",
        "min_agent_version": MIN_AGENT_VERSION,
        "order": order,
        "default_order": [n for n in order if n in set(default_order)],
        "services": entries,
        "unknown": UNKNOWN,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--compose", default=str(DEFAULT_COMPOSE))
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--check", action="store_true", help="exit non-zero if out differs")
    args = ap.parse_args(argv)
    spec = build_spec(Path(args.compose))
    raw = json.dumps(spec, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    out = Path(args.out)
    if args.check:
        try:
            same = out.read_text(encoding="utf-8") == raw
        except OSError:
            same = False
        if not same:
            print(f"container spec out of date: {out}")
            return 1
        print(f"container spec up to date: {len(spec['services'])} services")
        return 0
    out.write_text(raw, encoding="utf-8")
    print(f"wrote {out}: {len(spec['services'])} services, default_order={len(spec['default_order'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
