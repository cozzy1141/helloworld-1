#!/usr/bin/env python3
"""PROVISION-DEGRADED-3REPO: stage control-plane per-repo envs into lane kernel.

现网只有控制面 cred-broker 目录存在 lane-<repo>.env；租约 kernel 里既没有
/home/colab 也没有 /home/collin，原先的 per-repo 读取分支看不到这些文件，
四仓全部回落 process_env（单仓 exact-repo capability）导致三仓 403。

修复契约：控制面在注入 capability 时收集 lane-<repo>.env，随同七值把四份
per-repo env 与 generic lane.env 写入租约 kernel 的 0600 staging 目录，并把
BRIDGE_CRED_LEASE_ENV_FILE 指向它；workspace_provision 继续按既有 per-repo
逻辑读取，不改变 capability 边界、不回退 PAT。
"""

from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import gitcred_capability as gc  # noqa: E402
import workspace_provision as wp  # noqa: E402

REPO_NAMES = ("bridge", "colab-lab", "newapi", "one-agent")
FRESH = "2099-01-01T00:00:00Z"
FRESH_MAX = "2099-01-02T00:00:00Z"


def _fp(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _pairs(token: str, lane: str, lease: str) -> dict[str, str]:
    return {
        "BRIDGE_CRED_URL": "https://cred.example.invalid/v1/cred",
        "BRIDGE_CRED_TOKEN": token,
        "BRIDGE_CRED_EXPIRES": FRESH,
        "BRIDGE_CRED_MAX_EXPIRES": FRESH_MAX,
        "BRIDGE_CRED_ID": "cap-" + lane + "-" + lease,
        "BRIDGE_CRED_LANE": lane,
        "BRIDGE_CRED_LEASE": lease,
    }


def _env_text(token: str, lane: str, lease: str) -> str:
    return "\n".join(f"{k}={v}" for k, v in _pairs(token, lane, lease).items()) + "\n"


def _auth_runner(token_by_repo: dict[str, str], captured: list[dict]):
    class R:
        def __init__(self, rc: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = rc
            self.stdout = stdout
            self.stderr = stderr

    def runner(argv, timeout=None, env=None):
        if argv[:2] == ["git", "clone"]:
            url = argv[-2]
            clone_dir = Path(argv[-1])
            repo = url.rstrip("/").rsplit("/", 1)[-1]
            if repo.endswith(".git"):
                repo = repo[:-4]
            token = str((env or {}).get("BRIDGE_CRED_TOKEN") or "")
            captured.append(
                {
                    "repo": repo,
                    "token_fp": _fp(token),
                    "lease": str((env or {}).get("BRIDGE_CRED_LEASE") or ""),
                    "lane": str((env or {}).get("BRIDGE_CRED_LANE") or ""),
                }
            )
            if token_by_repo.get(repo) != token:
                return R(
                    128,
                    stderr=(
                        f"Cloning into '{clone_dir}'...\n"
                        f"fatal: unable to access '{url}': "
                        "The requested URL returned error: 403\n"
                    ),
                )
            (clone_dir / ".git").mkdir(parents=True, exist_ok=True)
            return R(0)
        if "rev-parse" in argv:
            return R(0, stdout="a" * 40 + "\n")
        if "remote.origin.url" in argv:
            return R(0, stdout=argv[argv.index("-C") + 1] + "/origin\n")
        return R(0)

    return runner


def test_injection_stages_control_plane_per_repo_envs_for_lane(tmp_path: Path):
    cred = tmp_path / "control-plane-cred-broker"
    cred.mkdir()
    tokens = {name: f"cbt_stage-{name}-exact-0001" for name in REPO_NAMES}
    bridge_token = tokens["bridge"]
    # 控制面 generic lane.env 是 bridge-bound（等同 dispatch env）。
    (cred / "lane.env").write_text(
        _env_text(bridge_token, "lane-bridge", "lease-bridge"), encoding="utf-8"
    )
    for name in REPO_NAMES:
        (cred / f"lane-{name}.env").write_text(
            _env_text(tokens[name], f"lane-{name}", f"lease-{name}"),
            encoding="utf-8",
        )

    control_env = {
        k: v for k, v in os.environ.items() if not k.startswith("BRIDGE_CRED_")
    }
    control_env[gc.LEASE_ENV_FILE_ENV] = str(cred / "lane.env")
    control_pairs = gc.collect(environ=control_env)
    assert control_pairs["BRIDGE_CRED_TOKEN"] == bridge_token
    repo_envs = gc.collect_repo_envs(REPO_NAMES, environ=control_env)
    assert set(repo_envs) == set(REPO_NAMES)
    assert repo_envs["newapi"]["BRIDGE_CRED_TOKEN"] == tokens["newapi"]

    empty_home = tmp_path / "empty-home"
    empty_home.mkdir()
    remote_stage = tmp_path / "remote-kernel-cred-broker"
    saved = dict(os.environ)
    try:
        for key in list(os.environ):
            if key.startswith("BRIDGE_CRED_") or key.startswith("GIT_CONFIG_"):
                os.environ.pop(key, None)
        os.environ.pop("GIT_CONFIG_COUNT", None)
        os.environ["HOME"] = str(empty_home)
        code = gc.injection_code(
            control_pairs,
            homes=(str(empty_home),),
            require_helper=False,
            repo_envs=repo_envs,
            stage_dir=str(remote_stage),
        )
        ns: dict = {}
        exec(compile(code, "<gitcred-injection>", "exec"), ns)
        assert os.environ[gc.LEASE_ENV_FILE_ENV] == str(remote_stage / "lane.env")
        for name in REPO_NAMES:
            path = remote_stage / f"lane-{name}.env"
            assert path.exists()
            assert (path.stat().st_mode & 0o777) == 0o600

        captured: list[dict] = []
        result = wp.provision_workspaces(
            work_root=str(tmp_path / "work"),
            # Keep this staging test scoped to the four staged repo envs.
            repos=[dict(item) for item in wp.WORKSPACE_REPOS if item["name"] in REPO_NAMES],
            env=dict(os.environ),
            runner=_auth_runner(tokens, captured),
        )
    finally:
        os.environ.clear()
        os.environ.update(saved)

    assert result["complete"] is True, result.get("failed")
    assert result["degraded"] is False
    assert sorted(result["provisioned"]) == sorted(REPO_NAMES)
    assert len(captured) == 4
    by_repo = {item["repo"]: item for item in captured}
    for name in REPO_NAMES:
        assert by_repo[name]["token_fp"] == _fp(tokens[name])
        assert by_repo[name]["lease"] == f"lease-{name}"
        assert by_repo[name]["lane"] == f"lane-{name}"
        assert result["repos"][name]["capability"]["source"] == "repo_env"
        assert result["repos"][name]["capability"]["env_file"].endswith(
            f"lane-{name}.env"
        )


def test_collect_repo_envs_default_lease_env_path_tolerates_missing_repo(tmp_path: Path):
    """生产形态：无 LEASE_ENV_FILE 覆盖，默认候选路径 + 部分 per-repo 文件。"""
    from unittest import mock

    cred = tmp_path / "control-plane-cred-broker"
    cred.mkdir()
    tokens = {
        "bridge": "cbt_default-bridge-0001",
        "colab-lab": "cbt_default-colab-0001",
        "newapi": "cbt_default-newapi-0001",
        "one-agent": "cbt_default-oneagent-0001",
    }
    (cred / "lane.env").write_text(
        _env_text(tokens["bridge"], "lane-bridge", "lease-bridge"), encoding="utf-8"
    )
    (cred / "lane-newapi.env").write_text(
        _env_text(tokens["newapi"], "lane-newapi", "lease-newapi"),
        encoding="utf-8",
    )
    control_env = {
        k: v for k, v in os.environ.items() if not k.startswith("BRIDGE_CRED_")
    }
    control_env.pop(gc.LEASE_ENV_FILE_ENV, None)
    with mock.patch.object(gc, "LEASE_ENV_DEFAULT_PATHS", (str(cred / "lane.env"),)):
        control_pairs = gc.collect(environ=control_env)
        repo_envs = gc.collect_repo_envs(REPO_NAMES, environ=control_env)
    assert control_pairs["BRIDGE_CRED_TOKEN"] == tokens["bridge"]
    assert set(repo_envs) == {"newapi"}
    assert repo_envs["newapi"]["BRIDGE_CRED_TOKEN"] == tokens["newapi"]
    # bridge/colab-lab/one-agent 缺失 per-repo 文件时静默跳过，由 generic 兜底。
    assert gc.scrub_code().count(gc.REPO_ENV_STAGE_DIR) >= 1
