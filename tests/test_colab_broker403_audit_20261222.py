#!/usr/bin/env python3
"""COLAB-BROKER403-AUDIT: capability selection must follow the repo binding.

现场缺陷（2026-12-22 容器实测）：

* 进程 env 是 colab-lab-bound capability（dispatch 注入），
  ``lane.env`` 是 bridge-bound；
* bridge 没有 ``lane-<repo>.env`` 时，旧逻辑只比较 ``BRIDGE_CRED_EXPIRES``，
  进程 env 较新就会把 colab-lab 的票拿去 clone bridge → broker 403 /
  ``auth_or_403``；
* 租约 kernel 的 staging 目录 ``/tmp/.colab-lab/cred-broker`` 未进入默认
  候选路径时，未注入 ``BRIDGE_CRED_LEASE_ENV_FILE`` 的 lane 看不到
  ``lane-<repo>.env``，同样退化成错仓票。

修复契约：候选能力用 broker 自服务 ``GET /v1/capability/self`` 核对 repo
绑定（只读、不返回 token、不放宽任何 grant）；进程 env 与 lane.env 指向同一
token 时不做网络请求，保持原行为。真实 broker 联调见结算报告「冒烟」。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import workspace_provision as wp  # noqa: E402

FRESH_PROC = "2099-01-02T00:00:00Z"
FRESH_LANE = "2099-01-01T00:00:00Z"
FRESH_MAX = "2099-01-03T00:00:00Z"


def _pairs(token: str, lane: str, lease: str, expires: str) -> dict[str, str]:
    return {
        "BRIDGE_CRED_URL": "https://cred.example.invalid/v1/cred",
        "BRIDGE_CRED_TOKEN": token,
        "BRIDGE_CRED_EXPIRES": expires,
        "BRIDGE_CRED_MAX_EXPIRES": FRESH_MAX,
        "BRIDGE_CRED_ID": "cap-" + lane,
        "BRIDGE_CRED_LANE": lane,
        "BRIDGE_CRED_LEASE": lease,
    }


def _env_text(pairs: dict[str, str]) -> str:
    return "\n".join(f"{k}={v}" for k, v in pairs.items()) + "\n"


def test_default_lane_env_candidates_include_lease_stage_dir(tmp_path: Path):
    """租约 kernel 只挂 staging 目录时，未显式给 env 文件也能找到 lane.env。"""
    env = {"HOME": str(tmp_path), "PATH": os.environ.get("PATH", "")}
    paths = [str(p) for p in wp._lease_env_candidate_paths(env)]
    assert "/tmp/.colab-lab/cred-broker/lane.env" in paths


def test_capability_selection_follows_broker_self_repo_binding(tmp_path: Path):
    cred = tmp_path / "cred-broker"
    cred.mkdir()
    proc_token = "cbt_colab-lab-bound-0001"
    lane_token = "cbt_bridge-bound-0002"
    proc_pairs = _pairs(proc_token, "lane-colab-lab", "lease-colab", FRESH_PROC)
    lane_pairs = _pairs(lane_token, "lane-bridge", "lease-bridge", FRESH_LANE)
    lane_env = cred / "lane.env"
    lane_env.write_text(_env_text(lane_pairs), encoding="utf-8")

    env = {
        "HOME": str(tmp_path / "empty-home"),
        "PATH": os.environ.get("PATH", ""),
        wp.LEASE_ENV_FILE_ENV: str(lane_env),
        **proc_pairs,
    }
    (tmp_path / "empty-home").mkdir()

    seen: list[str] = []

    def fake_self_lookup(pairs, *args, **kwargs):
        token = str(pairs.get("BRIDGE_CRED_TOKEN") or "")
        seen.append(token)
        if token == proc_token:
            return {"id": "cap-lane-colab-lab", "status": "active",
                    "repo": "stickland1101/colab-lab.git", "grants": []}
        if token == lane_token:
            return {"id": "cap-lane-bridge", "status": "active",
                    "repo": "stickland1101/bridge.git", "grants": []}
        return None

    class R:
        def __init__(self, rc, stdout="", stderr=""):
            self.returncode = rc
            self.stdout = stdout
            self.stderr = stderr

    captured: list[dict] = []

    def runner(argv, timeout=None, env=None):
        if argv[:2] == ["git", "clone"]:
            clone_dir = Path(argv[-1])
            token = str((env or {}).get("BRIDGE_CRED_TOKEN") or "")
            captured.append({"token": token, "lease": (env or {}).get("BRIDGE_CRED_LEASE")})
            if token != lane_token:
                return R(128, stderr="fatal: unable to access: The requested URL returned error: 403\n")
            (clone_dir / ".git").mkdir(parents=True, exist_ok=True)
            return R(0)
        if "rev-parse" in argv:
            return R(0, stdout="a" * 40 + "\n")
        if "remote.origin.url" in argv:
            return R(0, stdout=str(tmp_path / "work" / "bridge") + "/origin\n")
        return R(0)

    saved = wp._capability_self_lookup
    wp._capability_self_lookup = fake_self_lookup
    try:
        result = wp.provision_workspaces(
            work_root=str(tmp_path / "work"),
            repos=[{"name": "bridge", "url": "https://github.com/stickland1101/bridge.git"}],
            runner=runner,
            env=env,
        )
    finally:
        wp._capability_self_lookup = saved

    assert result["complete"] is True, result
    assert result["failed"] == []
    assert captured and captured[0]["token"] == lane_token
    assert captured[0]["lease"] == "lease-bridge"
    assert proc_token not in str(result)
    assert lane_token not in str(result)
    meta = result["repos"]["bridge"]["capability"]
    assert meta.get("source") == "lane_env"
    assert meta.get("self_check") == "repo_match"
    assert meta.get("repo_binding") == "bridge"
    assert proc_token in seen and lane_token in seen
