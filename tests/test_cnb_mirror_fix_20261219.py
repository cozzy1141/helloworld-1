#!/usr/bin/env python3
"""Acceptance check for GHA Docker PR path-filter coverage (2026-12-19).

The GHA main push remains intentionally unfiltered; only pull_request paths
must cover every Docker build input so PR validation cannot be silently
skipped when image inputs change.
"""
from __future__ import annotations

import fnmatch
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent


def _github_on() -> dict:
    data = yaml.safe_load((ROOT / ".github/workflows/docker.yml").read_text(encoding="utf-8"))
    # PyYAML parses the YAML 1.1 key `on` as boolean True.
    return data.get("on", data.get(True))


def _matches(path: str, patterns: list[str]) -> bool:
    for pat in patterns:
        if pat.endswith("/**"):
            if path.startswith(pat[:-3] + "/"):
                return True
        elif "/" not in pat and "*" not in pat and "?" not in pat:
            if path == pat:
                return True
        elif fnmatch.fnmatchcase(path, pat):
            return True
    return False


def test_github_pr_paths_cover_docker_image_inputs():
    paths = _github_on()["pull_request"]["paths"]
    required = [
        "Dockerfile",
        ".dockerignore",
        "executor.yaml",
        "requirements.txt",
        "pyproject.toml",
        "docker/entrypoint.sh",
        "harness/config.py",
        "scripts/verify_go_toolchain.sh",
        ".github/workflows/docker.yml",
    ]
    missing = [p for p in required if not _matches(p, paths)]
    assert not missing, f"GHA pull_request.paths misses Docker inputs: {missing}; paths={paths}"
