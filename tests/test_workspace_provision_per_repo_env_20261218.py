#!/usr/bin/env python3
"""PROVISION-PER-REPO-ENV: provisioning clones each repo with its own lane env.

现网形态：dispatch/process env 和 cred-broker/lane.env 是 bridge-bound exact-repo
capability，而 cred-broker 目录另有 lane-<repo>.env 四份 per-repo fresh env
（cred-lease watch 续写）。provisioning 必须按 repo 选 lane-<repo>.env，而不是
把 bridge 七值复用到其它三个仓库（否则 broker 403，provision 永远 PARTIAL）。
"""

from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import workspace_provision as wp  # noqa: E402

REPO_NAMES = ("bridge", "colab-lab", "newapi", "one-agent")


def _four_repo_defs() -> list[dict[str, str]]:
    """Explicit four-repo list: per-repo env isolation keeps its original scope."""
    return [dict(item) for item in wp.WORKSPACE_REPOS if item["name"] in REPO_NAMES]


FRESH = "2099-01-01T00:00:00Z"
FRESH_MAX = "2099-01-02T00:00:00Z"


def _fp(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def _env_text(token: str, lane: str, lease: str, *, expires: str = FRESH) -> str:
    pairs = {
        "BRIDGE_CRED_URL": "https://cred.example.invalid/v1/cred",
        "BRIDGE_CRED_TOKEN": token,
        "BRIDGE_CRED_EXPIRES": expires,
        "BRIDGE_CRED_MAX_EXPIRES": FRESH_MAX,
        "BRIDGE_CRED_ID": "cap-" + lane + "-" + lease,
        "BRIDGE_CRED_LANE": lane,
        "BRIDGE_CRED_LEASE": lease,
    }
    return "\n".join(f"{k}={v}" for k, v in pairs.items()) + "\n"


def _clean_env(tmp_path: Path, cred_dir: Path) -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith("BRIDGE_CRED_")
        and not k.startswith("GIT_CONFIG_KEY_")
        and not k.startswith("GIT_CONFIG_VALUE_")
    }
    env.pop("GIT_CONFIG_COUNT", None)
    env["HOME"] = str(tmp_path / "empty-home")
    (tmp_path / "empty-home").mkdir(exist_ok=True)
    env["BRIDGE_CRED_LEASE_ENV_FILE"] = str(cred_dir / "lane.env")
    return env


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
                    "argv": list(argv),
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


def _write_per_repo_envs(cred_dir: Path, tokens: dict[str, str]) -> None:
    for name in REPO_NAMES:
        (cred_dir / f"lane-{name}.env").write_text(
            _env_text(tokens[name], f"lane-{name}", f"lease-{name}"),
            encoding="utf-8",
        )


def test_four_repos_clone_with_corresponding_per_repo_lane_env(tmp_path: Path):
    cred = tmp_path / "cred-broker"
    cred.mkdir()
    tokens = {name: f"cbt_test-{name}-exact-0001" for name in REPO_NAMES}
    bridge_token = tokens["bridge"]
    # 现网 lane.env / dispatch env 都是 bridge-bound capability（与 lane-bridge.env
    # 同一个 bridge exact-repo 能力）；另外三仓各有自己的 lane-<repo>.env。
    (cred / "lane.env").write_text(
        _env_text(bridge_token, "lane-bridge", "lease-bridge"), encoding="utf-8"
    )
    _write_per_repo_envs(cred, tokens)
    env = _clean_env(tmp_path, cred)
    # dispatch 进程 env 七值齐全且 EXPIRES 比 per-repo 文件更晚；也必须按 repo
    # 选 lane-<repo>.env，不能让 bridge-bound 进程 env 遮蔽 per-repo env。
    env.update(
        {
            "BRIDGE_CRED_URL": "https://cred.example.invalid/v1/cred",
            "BRIDGE_CRED_TOKEN": bridge_token,
            "BRIDGE_CRED_EXPIRES": "2099-12-31T00:00:00Z",
            "BRIDGE_CRED_MAX_EXPIRES": "2099-12-31T01:00:00Z",
            "BRIDGE_CRED_ID": "cap-bridge-process",
            "BRIDGE_CRED_LANE": "lane-bridge",
            "BRIDGE_CRED_LEASE": "lease-bridge",
        }
    )
    captured: list[dict] = []
    result = wp.provision_workspaces(
        work_root=str(tmp_path / "work"),
        repos=_four_repo_defs(),
        env=env,
        runner=_auth_runner(tokens, captured),
    )

    assert result["complete"] is True, {
        "failed": result.get("failed"),
        "reasons": {k: v.get("reason") for k, v in result.get("repos", {}).items()},
    }
    assert result["degraded"] is False
    assert sorted(result["provisioned"]) == sorted(REPO_NAMES)
    assert len(captured) == 4
    by_repo = {item["repo"]: item for item in captured}
    for name in REPO_NAMES:
        assert by_repo[name]["token_fp"] == _fp(tokens[name])
        assert by_repo[name]["lease"] == f"lease-{name}"
        assert by_repo[name]["lane"] == f"lane-{name}"
        assert result["repos"][name]["capability"]["env_file"].endswith(
            f"lane-{name}.env"
        )


def test_degraded_retry_after_missing_repo_env_turns_green(tmp_path: Path):
    cred = tmp_path / "cred-broker"
    cred.mkdir()
    tokens = {name: f"cbt_test-{name}-exact-0002" for name in REPO_NAMES}
    bridge_token = tokens["bridge"]
    (cred / "lane.env").write_text(
        _env_text(bridge_token, "lane-bridge", "lease-bridge"), encoding="utf-8"
    )
    # 第一轮只有 bridge 的 per-repo env：其余三仓 403 降级。
    (cred / "lane-bridge.env").write_text(
        _env_text(tokens["bridge"], "lane-bridge", "lease-bridge"), encoding="utf-8"
    )
    env = _clean_env(tmp_path, cred)
    work = tmp_path / "work"
    first_captured: list[dict] = []
    first = wp.provision_workspaces(
        work_root=str(work),
        repos=_four_repo_defs(),
        env=env,
        runner=_auth_runner(tokens, first_captured),
    )
    assert first["degraded"] is True
    assert first["provisioned"] == ["bridge"]
    assert first["failed"] == ["colab-lab", "newapi", "one-agent"]
    for name in ("colab-lab", "newapi", "one-agent"):
        assert first["repos"][name]["reason"] == "auth_or_403"
        assert not (work / name / ".git").exists()

    # 第二轮补齐 per-repo env（degraded 重试保留）：只克隆剩余三仓并转绿。
    _write_per_repo_envs(cred, tokens)
    second_captured: list[dict] = []
    second = wp.provision_workspaces(
        work_root=str(work),
        repos=_four_repo_defs(),
        env=env,
        runner=_auth_runner(tokens, second_captured),
    )
    assert second["complete"] is True, second.get("failed")
    assert second["degraded"] is False
    assert second["existing"] == ["bridge"]
    assert sorted(second["provisioned"]) == sorted(["colab-lab", "newapi", "one-agent"])
    assert sorted(item["repo"] for item in second_captured) == sorted(
        ["colab-lab", "newapi", "one-agent"]
    )
    for name in REPO_NAMES:
        assert (work / name / ".git").exists()


def test_embedded_bootstrap_template_uses_per_repo_lane_env(tmp_path: Path):
    import colab_templates as ct

    ns: dict = {"__name__": "workspace_provision_template_test"}
    exec(compile(ct._WORKSPACE_PROVISION_TEMPLATE, "<workspace-provision-template>", "exec"), ns)
    cred = tmp_path / "cred-broker"
    cred.mkdir()
    tokens = {name: f"cbt_test-{name}-exact-0003" for name in REPO_NAMES}
    bridge_token = tokens["bridge"]
    (cred / "lane.env").write_text(
        _env_text(bridge_token, "lane-bridge", "lease-bridge"), encoding="utf-8"
    )
    _write_per_repo_envs(cred, tokens)
    captured: list[dict] = []
    result = ns["provision_workspaces"](
        work_root=str(tmp_path / "work"),
        repos=_four_repo_defs(),
        env=_clean_env(tmp_path, cred),
        runner=_auth_runner(tokens, captured),
    )
    assert result["complete"] is True, result.get("failed")
    assert len(captured) == 4
    for item in captured:
        assert item["token_fp"] == _fp(tokens[item["repo"]])
