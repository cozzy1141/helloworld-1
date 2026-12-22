#!/usr/bin/env python3
"""CRED-TRAFFIC-S2-MIRROR-GATE fail-first 门（2026-12-23）。

本文件只锁定 S2 目标契约，不修改生产实现；在 ``harness/cred_mirror.py``
接线前应保持红色（预期失败）。四道门：

1. ``mirror freshness``：租约本地 bare mirror 的新鲜度标记/TTL/定向 refresh；
2. ``single-repo isolation``：一仓一 bare mirror、lane clone 只引用同仓 mirror；
3. ``revocation unreadable``：capability 撤销后不能 refresh/读取新修订，且任何
   本地文件/返回证据都不落 token；
4. ``traffic comparison``：warm mirror + ``clone --reference`` 相比直连 clone
   不把 pack 复制进每个 lane。

测试只用本地小 git 仓与假的 capability 占位串，不联网、不打印真实令牌。
"""

from __future__ import annotations

import importlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

TOKEN_SENTINEL = "cbt_gate_sentinel_not_a_real_token_0001"
_REQUIRED_API = (
    "MirrorError",
    "MirrorFreshnessError",
    "MirrorIsolationError",
    "MARKER_NAME",
    "mirror_dir",
    "ensure_mirror",
    "clone_reference",
)


def _load_contract():
    """加载 S2 目标模块；未接线时让四道门各自失败并给出清晰原因。"""
    try:
        mod = importlib.import_module("cred_mirror")
    except Exception as exc:  # noqa: BLE001 - 门要报告缺失模块原文
        pytest.fail(
            "S2 contract missing: harness/cred_mirror.py is not wired yet "
            f"({type(exc).__name__}: {exc})"
        )
    missing = [name for name in _REQUIRED_API if not hasattr(mod, name)]
    if missing:
        pytest.fail(f"S2 contract incomplete: harness/cred_mirror.py lacks {missing}")
    return mod


def _git(cwd: Path, *args: str, env: dict[str, str] | None = None) -> str:
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    return proc.stdout.strip()


def _git_env(tmp_path: Path) -> dict[str, str]:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    cfg = tmp_path / "gitconfig"
    if not cfg.exists():
        cfg.write_text("", encoding="utf-8")
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(home),
        "GIT_CONFIG_GLOBAL": str(cfg),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_TERMINAL_PROMPT": "0",
        "LANG": "C.UTF-8",
        "BRIDGE_CRED_URL": "https://cred.example.invalid/v1/cred",
        "BRIDGE_CRED_TOKEN": TOKEN_SENTINEL,
        "BRIDGE_CRED_EXPIRES": "2099-01-01T00:00:00Z",
        "BRIDGE_CRED_MAX_EXPIRES": "2099-01-02T00:00:00Z",
        "BRIDGE_CRED_ID": "cap-gate-0001",
        "BRIDGE_CRED_LANE": "lane-gate",
        "BRIDGE_CRED_LEASE": "lease-gate",
    }
    return env


def _make_remote(tmp_path: Path, name: str, *, files: int = 4) -> tuple[Path, str]:
    src = tmp_path / f"src-{name}"
    src.mkdir()
    _git(src, "init", "-q", "-b", "main")
    _git(src, "config", "user.email", "gate@local.invalid")
    _git(src, "config", "user.name", "gate")
    for idx in range(files):
        (src / f"file-{idx}.txt").write_text(
            "\n".join(f"{name}-{idx}-line-{n}-" + "x" * 32 for n in range(120)) + "\n",
            encoding="utf-8",
        )
    _git(src, "add", "-A")
    _git(src, "commit", "-qm", "init")
    bare = tmp_path / "remotes" / f"{name}.git"
    bare.parent.mkdir(parents=True, exist_ok=True)
    _git(tmp_path, "clone", "-q", "--bare", str(src), str(bare))
    return src, bare.resolve().as_uri()


def _commit(src: Path, text: str) -> str:
    (src / "change.txt").write_text(text + "\n", encoding="utf-8")
    _git(src, "add", "change.txt")
    _git(src, "commit", "-qm", text)
    return _git(src, "rev-parse", "HEAD")


def _recording_runner(commands: list[list[str]]):
    def run(cmd, **kwargs):
        commands.append([str(part) for part in cmd])
        return subprocess.run(cmd, **kwargs)

    return run


def _cmd_text(cmd: list[str]) -> str:
    return " ".join(str(part) for part in cmd)


def _pack_bytes(repo: Path) -> int:
    objects = repo / ".git" / "objects" if (repo / ".git").exists() else repo / "objects"
    packs = list(objects.rglob("*.pack"))
    return sum(path.stat().st_size for path in packs if path.is_file())


def _assert_no_token(roots: list[Path], extra_text: str = "") -> None:
    assert TOKEN_SENTINEL not in extra_text
    for root in roots:
        if not root.exists():
            continue
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            try:
                if path.stat().st_size > 2_000_000:
                    continue
                text = path.read_bytes().decode("utf-8", errors="ignore")
            except OSError:
                continue
            assert TOKEN_SENTINEL not in text, f"token sentinel leaked into {path}"


def test_gate_mirror_freshness(tmp_path: Path):
    """门 1：mirror 有新鲜度标记；fresh 零网络；过期/缺失必须 refresh。"""
    mod = _load_contract()
    _src, remote = _make_remote(tmp_path, "repoA")
    env = _git_env(tmp_path)
    mirror_root = tmp_path / "mirrors"
    commands: list[list[str]] = []
    now = [1000.0]
    kwargs = dict(
        mirror_root=mirror_root,
        env=env,
        runner=_recording_runner(commands),
        now_fn=lambda: now[0],
        ttl_s=100.0,
        lease_id="lease-gate",
    )

    first = mod.ensure_mirror("repoA", remote, **kwargs)
    mirror = mod.mirror_dir("repoA", mirror_root=mirror_root)
    marker = mirror / mod.MARKER_NAME
    assert first["refreshed"] is True and first["network_fetches"] == 1
    assert marker.is_file(), f"missing mirror freshness marker: {marker}"
    assert (mirror / "HEAD").is_file()
    marker_doc = json.loads(marker.read_text(encoding="utf-8"))
    assert marker_doc.get("repo") == "repoA"
    assert marker_doc.get("remote") == remote
    assert marker_doc.get("fetched_at") == pytest.approx(1000.0)
    count_after_first = len(commands)

    now[0] = 1050.0
    second = mod.ensure_mirror("repoA", remote, **kwargs)
    assert second["refreshed"] is False and second["network_fetches"] == 0
    assert len(commands) == count_after_first, "fresh mirror must stay zero-network"

    now[0] = 1200.0
    third = mod.ensure_mirror("repoA", remote, **kwargs)
    assert third["refreshed"] is True and third["network_fetches"] == 1
    new_cmds = commands[count_after_first:]
    assert any("fetch" in _cmd_text(cmd) for cmd in new_cmds), new_cmds
    marker_doc = json.loads(marker.read_text(encoding="utf-8"))
    assert marker_doc.get("fetched_at") == pytest.approx(1200.0)
    _assert_no_token([mirror_root], repr(first) + repr(second) + repr(third))


def test_gate_single_repo_isolation(tmp_path: Path):
    """门 2：每仓独立 mirror；lane 只引用本仓 mirror；拒绝共享/越界 dest。"""
    mod = _load_contract()
    _src_a, remote_a = _make_remote(tmp_path, "repoA")
    _src_b, remote_b = _make_remote(tmp_path, "repoB")
    env = _git_env(tmp_path)
    mirror_root = tmp_path / "mirrors"
    lane_root = tmp_path / "lanes"
    now = [1000.0]
    common = dict(
        mirror_root=mirror_root,
        env=env,
        now_fn=lambda: now[0],
        ttl_s=1000.0,
        lease_id="lease-gate",
    )
    mod.ensure_mirror("repoA", remote_a, **common)
    mod.ensure_mirror("repoB", remote_b, **common)
    mirror_a = mod.mirror_dir("repoA", mirror_root=mirror_root).resolve()
    mirror_b = mod.mirror_dir("repoB", mirror_root=mirror_root).resolve()
    assert mirror_a != mirror_b

    out_a = mod.clone_reference(
        "repoA",
        remote_a,
        lane_root / "repoA-laneA",
        lane_root=lane_root,
        lane_id="laneA",
        **common,
    )
    out_b = mod.clone_reference(
        "repoB",
        remote_b,
        lane_root / "repoB-laneB",
        lane_root=lane_root,
        lane_id="laneB",
        **common,
    )
    dest_a = Path(out_a["dest"])
    dest_b = Path(out_b["dest"])
    for dest, own_mirror, other_mirror, remote in (
        (dest_a, mirror_a, mirror_b, remote_a),
        (dest_b, mirror_b, mirror_a, remote_b),
    ):
        alt = dest / ".git" / "objects" / "info" / "alternates"
        assert alt.is_file(), f"clone --reference did not write alternates: {dest}"
        entries = [
            Path(line.strip()).resolve()
            for line in alt.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        assert (own_mirror / "objects").resolve() in entries
        assert all(str(other_mirror) not in str(item) for item in entries)
        assert _git(dest, "config", "--get", "remote.origin.url") == remote

    with pytest.raises((mod.MirrorError, ValueError)):
        mod.mirror_dir("../repoA", mirror_root=mirror_root)
    with pytest.raises(mod.MirrorIsolationError):
        mod.clone_reference(
            "repoA",
            remote_a,
            tmp_path / "shared-checkout",
            lane_root=lane_root,
            lane_id="laneOut",
            **common,
        )
    with pytest.raises(mod.MirrorIsolationError):
        mod.clone_reference(
            "repoA",
            remote_a,
            dest_a,
            lane_root=lane_root,
            lane_id="laneA",
            **common,
        )
    _assert_no_token([mirror_root, lane_root], repr(out_a) + repr(out_b))


def test_gate_revocation_unreadable(tmp_path: Path):
    """门 3：撤销 capability 后不能 refresh/读新修订；旧 marker 不前进且零落盘。"""
    mod = _load_contract()
    src, remote = _make_remote(tmp_path, "repoA")
    env = _git_env(tmp_path)
    mirror_root = tmp_path / "mirrors"
    lane_root = tmp_path / "lanes"
    commands: list[list[str]] = []
    now = [1000.0]
    common = dict(
        mirror_root=mirror_root,
        env=env,
        now_fn=lambda: now[0],
        ttl_s=100.0,
        lease_id="lease-gate",
    )
    first = mod.ensure_mirror(
        "repoA", remote, runner=_recording_runner(commands), **common
    )
    mirror = mod.mirror_dir("repoA", mirror_root=mirror_root)
    marker = mirror / mod.MARKER_NAME
    marker_before = marker.read_text(encoding="utf-8")
    assert first["head"]
    _assert_no_token([mirror_root], repr(first))

    _commit(src, "after-revocation")
    _git(src, "push", "-q", remote, "HEAD:main")
    now[0] = 1200.0

    def revoked_runner(cmd, **kwargs):
        text = _cmd_text([str(part) for part in cmd])
        if "fetch" in text or "clone" in text:
            return subprocess.CompletedProcess(
                cmd,
                128,
                "",
                "fatal: authentication failed: capability revoked\n",
            )
        return subprocess.run(cmd, **kwargs)

    with pytest.raises(mod.MirrorError) as excinfo:
        mod.ensure_mirror("repoA", remote, runner=revoked_runner, **common)
    assert TOKEN_SENTINEL not in str(excinfo.value)
    assert marker.read_text(encoding="utf-8") == marker_before
    with pytest.raises(mod.MirrorFreshnessError):
        mod.clone_reference(
            "repoA",
            remote,
            lane_root / "repoA-laneRevoked",
            lane_root=lane_root,
            lane_id="laneRevoked",
            runner=_recording_runner([]),
            **common,
        )
    assert not (lane_root / "repoA-laneRevoked").exists()
    _assert_no_token([mirror_root, lane_root], str(excinfo.value))


def test_gate_traffic_comparison(tmp_path: Path):
    """门 4：warm mirror + clone --reference 的 lane 零 pack 复制且不重复取远端。"""
    mod = _load_contract()
    _src, remote = _make_remote(tmp_path, "repoA", files=6)
    env = _git_env(tmp_path)

    direct = tmp_path / "direct"
    proc = subprocess.run(
        ["git", "clone", "-q", "--no-checkout", remote, str(direct)],
        capture_output=True,
        text=True,
        env=env,
    )
    assert proc.returncode == 0, proc.stderr
    direct_pack_bytes = _pack_bytes(direct)
    assert direct_pack_bytes > 0, "direct clone baseline must transfer/write a pack"

    mirror_root = tmp_path / "mirrors"
    lane_root = tmp_path / "lanes"
    commands: list[list[str]] = []
    now = [1000.0]
    common = dict(
        mirror_root=mirror_root,
        env=env,
        runner=_recording_runner(commands),
        now_fn=lambda: now[0],
        ttl_s=1000.0,
        lease_id="lease-gate",
    )
    first = mod.ensure_mirror("repoA", remote, **common)
    assert first["network_fetches"] == 1
    mirror = mod.mirror_dir("repoA", mirror_root=mirror_root).resolve()

    lane_dests: list[Path] = []
    for lane_id in ("lane1", "lane2"):
        dest = lane_root / f"repoA-{lane_id}"
        out = mod.clone_reference(
            "repoA", remote, dest, lane_root=lane_root, lane_id=lane_id, **common
        )
        lane_dests.append(Path(out["dest"]))
        assert _pack_bytes(dest) == 0, f"reference clone copied packs into {dest}"
        alt = dest / ".git" / "objects" / "info" / "alternates"
        entries = [
            Path(line.strip()).resolve()
            for line in alt.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        assert (mirror / "objects").resolve() in entries

    ref_pack_bytes = sum(_pack_bytes(dest) for dest in lane_dests)
    assert ref_pack_bytes == 0
    assert ref_pack_bytes < direct_pack_bytes
    cmd_texts = [_cmd_text(cmd) for cmd in commands]
    bare_mirror_cmds = [
        text
        for text in cmd_texts
        if " clone " in f" {text} " and (" --bare " in f" {text} " or " --mirror " in f" {text} ")
    ]
    assert len(bare_mirror_cmds) == 1, cmd_texts
    assert not [text for text in cmd_texts if " fetch " in f" {text} "], cmd_texts
    ref_clone_cmds = [
        text for text in cmd_texts if " clone " in f" {text} " and " --reference " in f" {text} "
    ]
    assert len(ref_clone_cmds) == 2, cmd_texts
    assert all(str(mirror) in text for text in ref_clone_cmds)
    _assert_no_token([mirror_root, lane_root], repr(first) + str(direct_pack_bytes))
