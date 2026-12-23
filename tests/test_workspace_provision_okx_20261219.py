#!/usr/bin/env python3
"""OKX-WORKSPACE-PROVISION: bootstrap provisions the okx checkout at /work/okx.

现网：dispatch 目录 62 的 workdir 是 ``/work/okx``，但租约 bootstrap 的
``workspace_provision.WORKSPACE_REPOS`` 只有 bridge / colab-lab / newapi /
one-agent；okx 只走 ``okx_hygiene.clone_lane()`` 到 ``/work/.okx-lanes/okx-<id>``。
结果 okx lane 落到 ``/work/okx``（只有 ``.pi/mcp.json``）后被 Gate0 阻断。

FAIL_TO_PASS（修前红）：
1. ``WORKSPACE_REPOS`` 含 okx，且四个既有仓的顺序/URL 不变；
2. 默认 provisioning 在干净临时根上真的生成 ``/work/okx/.git``；
3. okx clone 子进程 env 仍走 broker ``insteadOf`` + ``!cred-git-helper``，
   不是匿名 github。

不联网：测试用本地 bare repo + GIT_CONFIG_GLOBAL insteadOf 映射真实
``https://github.com/stickland1101/<repo>.git``。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import workspace_provision as wp  # noqa: E402

CORE_REPOS = ("bridge", "colab-lab", "newapi", "one-agent")
OKX_URL = "https://github.com/stickland1101/okx.git"
BROKER = "https://code.stickland.top/v1/cred"


def _git(*args: str, cwd: Path | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args], cwd=None if cwd is None else str(cwd),
        text=True, capture_output=True, env=env, timeout=60,
    )


def _make_bare_repo(tmp_path: Path, name: str, commits: int = 2) -> Path:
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


def _repo_names() -> list[str]:
    return [str(item["name"]) for item in wp.WORKSPACE_REPOS]


def _global_config_rewriting_github(tmp_path: Path, local_repos: dict[str, Path]) -> Path:
    cfg = tmp_path / "gitconfig"
    lines: list[str] = []
    for name, bare in local_repos.items():
        lines += [
            f'[url "{bare.resolve().as_uri()}"]',
            f"\tinsteadOf = https://github.com/stickland1101/{name}.git",
        ]
    cfg.write_text("\n".join(lines) + "\n")
    return cfg


def _env_with_config(cfg: Path) -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_CONFIG_GLOBAL"] = str(cfg)
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def test_okx_is_appended_to_workspace_repos_without_reordering_four_repo_list():
    names = _repo_names()
    assert names[: len(CORE_REPOS)] == list(CORE_REPOS)
    assert "okx" in names
    assert wp.REPO_URLS["okx"] == OKX_URL


def test_default_provision_creates_work_okx_git_checkout(tmp_path: Path):
    names = _repo_names()
    local = {name: _make_bare_repo(tmp_path, name) for name in names}
    cfg = _global_config_rewriting_github(tmp_path, local)
    work = tmp_path / "work"

    result = wp.provision_workspaces(work_root=str(work), env=_env_with_config(cfg))

    assert result["complete"] is True, {
        "failed": result.get("failed"),
        "reasons": {k: v.get("reason") for k, v in result.get("repos", {}).items()},
    }
    assert result["degraded"] is False
    assert "okx" in result["provisioned"]
    assert sorted(result["provisioned"]) == sorted(names)
    target = work / "okx"
    assert (target / ".git").exists(), "okx was not provisioned at <work-root>/okx"
    head = _git("rev-parse", "--verify", "HEAD", cwd=target)
    assert head.returncode == 0 and len(head.stdout.strip()) == 40
    assert _git("config", "--get", "remote.origin.url", cwd=target).stdout.strip() == OKX_URL
    state = json.loads((work / ".colab-lab" / "workspace-provision.json").read_text())
    assert "okx" in state["provisioned"]


def test_okx_clone_env_keeps_broker_insteadof_and_cred_helper(tmp_path: Path):
    cred = tmp_path / "cred-broker"
    cred.mkdir()
    token = "cbt_okx-provision-exact-0001"
    (cred / "lane.env").write_text(
        "\n".join(
            [
                f"BRIDGE_CRED_URL={BROKER}",
                f"BRIDGE_CRED_TOKEN={token}",
                "BRIDGE_CRED_EXPIRES=2099-01-01T00:00:00Z",
                "BRIDGE_CRED_MAX_EXPIRES=2099-01-02T00:00:00Z",
                "BRIDGE_CRED_ID=cap-okx-lane-lease",
                "BRIDGE_CRED_LANE=lane-okx",
                "BRIDGE_CRED_LEASE=lease-okx",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    empty_home = tmp_path / "empty-home"
    empty_home.mkdir()
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith("BRIDGE_CRED_")
        and not k.startswith("GIT_CONFIG_KEY_")
        and not k.startswith("GIT_CONFIG_VALUE_")
    }
    env.pop("GIT_CONFIG_COUNT", None)
    env["HOME"] = str(empty_home)
    env["BRIDGE_CRED_LEASE_ENV_FILE"] = str(cred / "lane.env")

    captured: dict[str, dict] = {}

    class R:
        def __init__(self, rc: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = rc
            self.stdout = stdout
            self.stderr = stderr

    def runner(argv, timeout=None, env=None):
        if argv[:2] == ["git", "clone"]:
            url = argv[-2]
            name = url.rstrip("/").rsplit("/", 1)[-1]
            if name.endswith(".git"):
                name = name[:-4]
            captured[name] = {"argv": list(argv), "env": dict(env or {})}
            (Path(argv[-1]) / ".git").mkdir(parents=True, exist_ok=True)
            return R(0)
        if "rev-parse" in argv:
            return R(0, stdout="a" * 40 + "\n")
        if "remote.origin.url" in argv:
            return R(0, stdout="https://github.com/stickland1101/repo.git\n")
        return R(0)

    result = wp.provision_workspaces(
        work_root=str(tmp_path / "work"), env=env, runner=runner
    )
    assert result["complete"] is True, result.get("failed")
    assert "okx" in captured, "okx clone was not attempted"
    okx = captured["okx"]
    assert okx["argv"][-2] == OKX_URL
    run_env = okx["env"]
    count = int(run_env.get("GIT_CONFIG_COUNT") or 0)
    entries = {
        run_env.get(f"GIT_CONFIG_KEY_{idx}"): run_env.get(f"GIT_CONFIG_VALUE_{idx}")
        for idx in range(count)
    }
    assert entries.get("credential.helper") == "!cred-git-helper --direct"
    rewrite_key = f"url.{BROKER}/v1/git/git/github/.pushInsteadOf"
    assert entries.get(rewrite_key) == "git@github.com:"
    assert token == run_env.get("BRIDGE_CRED_TOKEN")
