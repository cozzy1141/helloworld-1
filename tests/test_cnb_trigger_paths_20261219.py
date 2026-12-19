#!/usr/bin/env python3
"""Acceptance check for colab-lab CNB main-push path filtering (2026-12-19).

Root cause under test: 05b1aba..main changes only reports/**, but `.cnb.yml`
main.push.ifModify only listed a subset of Dockerfile inputs and omitted
reports/docs. CNB therefore skipped builds for report-only main merges.

Run as pytest, or as a path-filter dry-run:
  python3 tests/test_cnb_trigger_paths_20261219.py \
      --dry-run --range 05b1aba..origin/main

This script never calls CNB or triggers a build.
"""
from __future__ import annotations

import argparse
import fnmatch
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent


def _yaml(path: str):
    return yaml.safe_load((ROOT / path).read_text(encoding="utf-8"))


def cnb_main_ifmodify() -> list[str]:
    data = _yaml(".cnb.yml")
    pipelines = data["main"]["push"]
    for pipeline in pipelines:
        if pipeline.get("name") == "docker-build-push":
            return list(pipeline.get("ifModify") or [])
    raise AssertionError("docker-build-push pipeline not found in .cnb.yml main.push")


def github_on() -> dict:
    data = _yaml(".github/workflows/docker.yml")
    # PyYAML parses the YAML 1.1 key `on` as boolean True.
    return data.get("on", data.get(True))


def dockerfile_copy_paths() -> list[str]:
    """Return representative repo-relative paths copied into the Docker image."""
    paths: list[str] = []
    for raw in (ROOT / "Dockerfile").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if not parts or parts[0].upper() not in {"COPY", "ADD"}:
            continue
        args = [p for p in parts[1:] if not p.startswith("--")]
        srcs = args[:-1]  # last token is destination
        for src in srcs:
            if src.startswith("http://") or src.startswith("https://"):
                continue
            if src.endswith("/"):
                paths.append(src + "__acceptance_probe__.bin")
            else:
                paths.append(src)
    return paths


def path_matches(path: str, patterns: list[str]) -> bool:
    for pat in patterns:
        if pat.endswith("/**"):
            prefix = pat[:-3]
            if path.startswith(prefix + "/"):
                return True
        elif "/" not in pat and "*" not in pat and "?" not in pat:
            if path == pat:
                return True
        elif fnmatch.fnmatchcase(path, pat):
            return True
    return False


def missing_required(paths: list[str], patterns: list[str]) -> list[str]:
    return [p for p in paths if not path_matches(p, patterns)]


def required_cnb_paths() -> list[str]:
    # Every Dockerfile COPY source, Dockerfile itself, build-context controls,
    # the CNB config itself, and report/docs-only commits (so each main SHA
    # still gets a build/tag).
    required = [
        "Dockerfile",
        ".dockerignore",
        ".cnb.yml",
        "reports/acceptance-probe-20261219.md",
        "docs/acceptance-probe-20261219.md",
    ]
    required.extend(dockerfile_copy_paths())
    # Preserve order while removing duplicates.
    return list(dict.fromkeys(required))


def test_cnb_main_ifmodify_covers_image_inputs_and_report_commits():
    patterns = cnb_main_ifmodify()
    missing = missing_required(required_cnb_paths(), patterns)
    assert not missing, (
        "CNB main.push.ifModify misses image-input or report/doc paths: "
        f"{missing}; patterns={patterns}"
    )


def test_github_main_push_remains_unfiltered():
    # Root-cause boundary: GHA main push has no paths filter; only PR runs are
    # path-filtered. This documents why the missing main images are CNB-side.
    on = github_on()
    assert "paths" not in (on.get("push") or {}), on.get("push")
    assert "paths" in (on.get("pull_request") or {})


def _git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def run_dry_range(rev_range: str) -> int:
    patterns = cnb_main_ifmodify()
    commits = _git("rev-list", "--first-parent", "--reverse", rev_range).splitlines()
    if not commits:
        print(f"no commits in range {rev_range}", file=sys.stderr)
        return 2
    skipped: list[tuple[str, list[str]]] = []
    total_paths = 0
    matched_paths = 0
    for commit in commits:
        subject = _git("show", "-s", "--format=%h %s", commit)
        changed = _git("diff", "--name-only", f"{commit}^1", commit).splitlines()
        changed = [p for p in changed if p]
        total_paths += len(changed)
        hits = [p for p in changed if path_matches(p, patterns)]
        matched_paths += len(hits)
        print(f"{subject}: changed={len(changed)} matched={len(hits)}")
        if not hits:
            skipped.append((subject, changed))
    print(
        f"range={rev_range} commits={len(commits)} paths={total_paths} "
        f"matched_paths={matched_paths} skipped_commits={len(skipped)}"
    )
    for subject, changed in skipped:
        sample = ", ".join(changed[:5])
        more = "" if len(changed) <= 5 else f" (+{len(changed) - 5} more)"
        print(f"SKIP {subject}: {sample}{more}")
    if skipped:
        print("FAIL: CNB main.push.ifModify would skip report/doc-only main commits")
        return 1
    print("PASS: every main commit in range matches CNB main.push.ifModify")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="required mode (no remote calls)")
    parser.add_argument("--range", dest="rev_range", help="git commit range to simulate")
    args = parser.parse_args(argv)
    patterns = cnb_main_ifmodify()
    missing = missing_required(required_cnb_paths(), patterns)
    print(f"CNB main.push.ifModify ({len(patterns)} patterns): {patterns}")
    if missing:
        print(f"FAIL: missing required path coverage: {missing}")
    if args.rev_range:
        range_rc = run_dry_range(args.rev_range)
        return 1 if missing or range_rc else 0
    if not args.dry_run:
        print("note: defaulting to local simulation; no remote/build triggered")
    return 0 if not missing else 1


if __name__ == "__main__":
    raise SystemExit(main())
