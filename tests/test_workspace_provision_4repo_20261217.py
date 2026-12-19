#!/usr/bin/env python3
"""PROVISIONING-4REPO: fresh-lease four-repo checkout acceptance (red first).

Covers the two FAIL_TO_PASS conditions and the guard rails:
1. clean temp work root + provisioning entry point => bridge / colab-lab /
   newapi / one-agent all have a real `.git` checkout at shallow depth;
2. one repo source missing/failing leaves the other three working (degrade +
   evidence), rather than failing the whole package;
3. idempotent re-run preserves existing lane dirty/untracked trees;
4. pre-existing non-git `.pi` dirs are preserved while grafting a checkout;
5. auth/403 evidence is bounded to <=300 chars and sanitized;
6. both Colab lease bootstrap and generic kernel-blocking bootstrap embed the
   same provisioning entry point, after staging and before bridge start.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402
import provider_bootstrap as pb  # noqa: E402

REPO_NAMES = ("bridge", "colab-lab", "newapi", "one-agent")


def _four_repo_defs() -> list[dict[str, str]]:
    """Explicit four-repo list: this file keeps the pre-okx behaviour under test."""
    return [
        {"name": name, "url": f"https://github.com/stickland1101/{name}.git"}
        for name in REPO_NAMES
    ]


def _git(*args: str, cwd: Path | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args], cwd=None if cwd is None else str(cwd),
        text=True, capture_output=True, env=env, timeout=60,
    )


def _make_bare_repo(tmp_path: Path, name: str, commits: int = 2) -> Path:
    """Create a local bare repo with real history (so depth can be asserted)."""
    src = tmp_path / "src" / name
    src.mkdir(parents=True)
    assert _git("init", "-q", "-b", "main", cwd=src).returncode == 0
    assert _git("config", "user.name", "lane-test", cwd=src).returncode == 0
    assert _git("config", "user.email", "lane-test@example.invalid", cwd=src).returncode == 0
    for idx in range(commits):
        (src / f"file-{idx}.txt").write_text(f"{name} revision {idx}\n")
        assert _git("add", ".", cwd=src).returncode == 0
        assert _git("commit", "-q", "-m", f"rev {idx}", cwd=src).returncode == 0
    bare = tmp_path / "remotes" / f"{name}.git"
    bare.parent.mkdir(parents=True, exist_ok=True)
    assert _git("clone", "-q", "--bare", str(src), str(bare)).returncode == 0
    return bare


def _global_config_rewriting_github(tmp_path: Path, local_repos: dict[str, Path]) -> Path:
    """GIT_CONFIG_GLOBAL mapping the real GitHub URLs to local bare repos."""
    cfg = tmp_path / "gitconfig"
    lines: list[str] = []
    for name, bare in local_repos.items():
        url = bare.resolve().as_uri()
        origin = f"https://github.com/stickland1101/{name}.git"
        lines += [f'[url "{url}"]', f"\tinsteadOf = {origin}"]
    cfg.write_text("\n".join(lines) + "\n")
    return cfg


def _env_with_config(cfg: Path) -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_CONFIG_GLOBAL"] = str(cfg)
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def _load_template_ns() -> dict:
    """Execute the embedded provision template exactly as bootstrap does."""
    ns: dict = {"__name__": "workspace_provision_template_test"}
    exec(compile(ct._WORKSPACE_PROVISION_TEMPLATE, "<workspace-provision-template>", "exec"), ns)
    return ns


def test_clean_work_root_provisions_four_repos_with_git_and_shallow_head(tmp_path: Path):
    import workspace_provision as wp

    local = {name: _make_bare_repo(tmp_path, name, commits=2) for name in REPO_NAMES}
    cfg = _global_config_rewriting_github(tmp_path, local)
    work = tmp_path / "work"
    calls: list[list[str]] = []

    def runner(argv, timeout=None, env=None):
        calls.append(list(argv))
        return subprocess.run(
            argv, text=True, capture_output=True, timeout=timeout, env=env
        )

    result = wp.provision_workspaces(
        work_root=str(work),
        repos=_four_repo_defs(),
        runner=runner,
        env=_env_with_config(cfg),
    )

    assert [r["name"] for r in wp.WORKSPACE_REPOS if r["name"] in REPO_NAMES] == list(REPO_NAMES)
    assert result["complete"] is True
    assert result["degraded"] is False
    assert sorted(result["provisioned"]) == sorted(REPO_NAMES)
    assert result["failed"] == []
    for name in REPO_NAMES:
        target = work / name
        assert (target / ".git").exists(), f"{name} missing .git"
        head = _git("rev-parse", "--verify", "HEAD", cwd=target)
        assert head.returncode == 0 and re.fullmatch(r"[0-9a-f]{40}", head.stdout.strip())
        # raw config value (remote get-url applies global insteadOf rewrite)
        assert _git("config", "--get", "remote.origin.url", cwd=target).stdout.strip() == (
            f"https://github.com/stickland1101/{name}.git"
        )
        # shallow clone: bounded depth 1 (source had 2 commits).
        count = _git("rev-list", "--count", "HEAD", cwd=target)
        assert count.stdout.strip() == "1", count.stdout + count.stderr
        assert (target / ".git" / "shallow").exists()
        entry = result["repos"][name]
        assert entry["status"] == "provisioned"
        assert entry["head"] == head.stdout.strip()
        assert entry["origin"] == f"https://github.com/stickland1101/{name}.git"

    clone_calls = [c for c in calls if c[:2] == ["git", "clone"]]
    assert len(clone_calls) == 4
    for cmd in clone_calls:
        assert "--depth" in cmd and cmd[cmd.index("--depth") + 1] == "1"
        assert "--no-tags" in cmd and "--single-branch" in cmd

    state = json.loads((work / ".colab-lab" / "workspace-provision.json").read_text())
    assert state["complete"] is True
    assert sorted(state["provisioned"]) == sorted(REPO_NAMES)


def test_one_repo_source_missing_leaves_other_three_working(tmp_path: Path):
    import workspace_provision as wp

    local = {name: _make_bare_repo(tmp_path, name) for name in REPO_NAMES if name != "newapi"}
    cfg = _global_config_rewriting_github(tmp_path, local)
    # newapi mapping deliberately points at a missing bare repo.
    cfg.write_text(
        cfg.read_text()
        + '[url "file://%s"]\n\tinsteadOf = https://github.com/stickland1101/newapi.git\n'
        % (tmp_path / "missing-newapi.git")
    )
    work = tmp_path / "work"
    result = wp.provision_workspaces(
        work_root=str(work), repos=_four_repo_defs(), env=_env_with_config(cfg)
    )

    assert result["degraded"] is True
    assert result["complete"] is False
    assert sorted(result["provisioned"]) == sorted(
        ["bridge", "colab-lab", "one-agent"]
    )
    assert result["failed"] == ["newapi"]
    assert result["repos"]["newapi"]["status"] == "failed"
    assert result["repos"]["newapi"]["error"]
    for name in ("bridge", "colab-lab", "one-agent"):
        assert (work / name / ".git").exists()
    assert not (work / "newapi" / ".git").exists()


def test_idempotent_rerun_preserves_lane_dirty_and_untracked_trees(tmp_path: Path):
    import workspace_provision as wp

    local = {name: _make_bare_repo(tmp_path, name) for name in REPO_NAMES}
    cfg = _global_config_rewriting_github(tmp_path, local)
    work = tmp_path / "work"
    env = _env_with_config(cfg)
    first = wp.provision_workspaces(
        work_root=str(work), repos=_four_repo_defs(), env=env
    )
    assert first["complete"] is True

    dirty = work / "colab-lab" / "file-0.txt"
    dirty.write_text("lane local edit, do not overwrite\n")
    untracked = work / "one-agent" / "lane-notes.md"
    untracked.write_text("lane scratch\n")
    head_before = _git("rev-parse", "HEAD", cwd=work / "bridge").stdout.strip()
    calls: list[list[str]] = []

    def runner(argv, timeout=None, env=None):
        calls.append(list(argv))
        return subprocess.run(
            argv, text=True, capture_output=True, timeout=timeout, env=env
        )

    second = wp.provision_workspaces(
        work_root=str(work), repos=_four_repo_defs(), runner=runner, env=env
    )
    assert second["complete"] is True
    assert sorted(second["existing"]) == sorted(REPO_NAMES)
    assert second["provisioned"] == []
    assert dirty.read_text() == "lane local edit, do not overwrite\n"
    assert untracked.read_text() == "lane scratch\n"
    assert _git("rev-parse", "HEAD", cwd=work / "bridge").stdout.strip() == head_before
    assert not any(c[:2] == ["git", "clone"] for c in calls)


def test_preexisting_non_git_dot_pi_dirs_are_preserved_when_grafted(tmp_path: Path):
    import workspace_provision as wp

    local = {name: _make_bare_repo(tmp_path, name) for name in REPO_NAMES}
    cfg = _global_config_rewriting_github(tmp_path, local)
    work = tmp_path / "work"
    for name in REPO_NAMES:
        (work / name / ".pi").mkdir(parents=True)
        (work / name / ".pi" / "settings.json").write_text('{"keep": true}\n')

    result = wp.provision_workspaces(
        work_root=str(work), repos=_four_repo_defs(), env=_env_with_config(cfg)
    )
    assert result["complete"] is True
    for name in REPO_NAMES:
        assert (work / name / ".git").exists()
        assert (work / name / ".pi" / "settings.json").read_text() == '{"keep": true}\n'
        assert (work / name / "file-0.txt").exists()


def test_auth_403_failure_evidence_is_sanitized_and_truncated_300_chars(tmp_path: Path):
    import workspace_provision as wp

    secret = "cbt_super-secret-token-value-123456"
    long_err = (
        "remote: HTTP Basic: Access denied fatal: Authentication failed for "
        f"'https://user:{secret}@github.com/stickland1101/bridge.git' "
        + "x" * 1000
        + " 403"
    )

    class R:
        returncode = 128
        stdout = ""
        stderr = long_err

    def runner(argv, timeout=None, env=None):
        if "clone" in argv:
            return R()
        return subprocess.CompletedProcess(argv, 0, "", "")

    repos = [
        {"name": name, "url": f"https://github.com/stickland1101/{name}.git"}
        for name in REPO_NAMES
    ]
    result = wp.provision_workspaces(
        work_root=str(tmp_path / "work"), repos=repos, runner=runner
    )
    assert result["degraded"] is True
    info = result["repos"]["bridge"]
    assert info["reason"] == "auth_or_403"
    assert len(info["error"]) <= 300
    assert secret not in info["error"]
    assert "user:" not in info["error"]
    # No exception escaped: bootstrap can continue and leave lane isolated fallback.
    assert result["failed"] == list(REPO_NAMES)


def test_bootstrap_entry_points_embed_same_provisioning_before_bridge_start():
    code = el.build_bootstrap(el.LeaseConfig(), "relay-token-sentinel")
    compile(code, "<colab-bootstrap-4repo>", "exec")
    assert "__BRIDGE_WORKSPACE_PROVISION__" in code
    assert "run_workspace_provision" in code
    idx_staging = code.index("STAGING_MARKER, json.dumps(staging_state")
    idx_prov = code.index('workspace_provision_state = run_workspace_provision(work_root="/work")')
    idx_start = code.index("pid = start_bridge()")
    assert idx_staging < idx_prov < idx_start
    # Degrade (did not hard-fail / did not add a second fail gate before start).
    assert "if not workspace_provision_state" not in code

    rendered = pb.render_kernel_blocking(
        pb.BootstrapSpec(provider="kaggle", name="kaggle", profile="kernel-blocking"),
        {"artifacts": []},
    )
    compile(rendered, "<kernel-bootstrap-4repo>", "exec")
    assert "__BRIDGE_WORKSPACE_PROVISION__" in rendered
    assert "run_workspace_provision" in rendered

    ns = _load_template_ns()
    assert callable(ns["provision_workspaces"])
    assert callable(ns["run_workspace_provision"])


def test_embedded_template_runs_and_degrades_with_marker_output(tmp_path: Path):
    ns = _load_template_ns()
    local = {name: _make_bare_repo(tmp_path, name) for name in REPO_NAMES if name != "one-agent"}
    cfg = _global_config_rewriting_github(tmp_path, local)
    cfg.write_text(
        cfg.read_text()
        + '[url "file://%s"]\n\tinsteadOf = https://github.com/stickland1101/one-agent.git\n'
        % (tmp_path / "missing-one-agent.git")
    )
    env = _env_with_config(cfg)
    work = tmp_path / "work"
    result = ns["run_workspace_provision"](
        work_root=str(work), repos=_four_repo_defs(), env=env
    )
    assert result["degraded"] is True
    assert result["failed"] == ["one-agent"]
    for name in ("bridge", "colab-lab", "newapi"):
        assert (work / name / ".git").exists()
    state = json.loads((work / ".colab-lab" / "workspace-provision.json").read_text())
    assert state["failed"] == ["one-agent"]


def test_active_lease_maintenance_code_prints_state_marker_and_lands_repos(tmp_path: Path):
    all_names = (*REPO_NAMES, "okx")
    local = {name: _make_bare_repo(tmp_path, name) for name in all_names}
    cfg = _global_config_rewriting_github(tmp_path, local)
    work = tmp_path / "work"
    code = ct.workspace_provision_code(work_root=str(work))
    proc = subprocess.run(
        [sys.executable, "-c", code],
        text=True,
        capture_output=True,
        env=_env_with_config(cfg),
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    marker = ct.WORKSPACE_PROVISION_STATE_MARKER + " "
    line = next(line for line in proc.stdout.splitlines() if line.startswith(marker))
    result = json.loads(line[len(marker):])
    assert result["complete"] is True
    assert result["degraded"] is False
    assert (work / ".colab-lab" / "workspace-provision.json").exists()
    assert "okx" in result["provisioned"]
    for name in all_names:
        assert (work / name / ".git").exists(), f"{name} missing .git"
