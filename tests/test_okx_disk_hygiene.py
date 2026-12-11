#!/usr/bin/env python3
"""OKX 磁盘卫生三件套：闸门 / 共享 clone / 结束清理的确定性测试。

无网络、无真实大仓：用小 git 仓 + 临时目录跑通完整机制；磁盘余量全部注入，
禁止真实 sleep / 真实 11G 数据。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402
import okx_hygiene as oh  # noqa: E402


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True)


@pytest.fixture
def fake_repo(tmp_path: Path) -> Path:
    src = tmp_path / "source-repo"
    src.mkdir()
    (src / "data" / "market").mkdir(parents=True)
    (src / "data" / "market" / "one.csv").write_text("a,b\n1,2\n")
    (src / "data" / "index").mkdir()
    (src / "data" / "index" / "idx.json").write_text("{}")
    (src / "README.md").write_text("fake okx\n")
    _git(src, "init", "-q", "-b", "main")
    _git(src, "config", "user.email", "test@local.invalid")
    _git(src, "config", "user.name", "test")
    _git(src, "add", "-A")
    _git(src, "commit", "-qm", "init")
    return src


def _usage(free_gib: float):
    return lambda _path: SimpleNamespace(free=int(free_gib * 1024**3))


def test_preflight_blocks_below_20gib_and_passes_at_threshold():
    with pytest.raises(oh.DiskSpaceBlocked, match="BLOCKED"):
        oh.check_free_space("/work", usage_fn=_usage(19.99))
    state = oh.check_free_space("/work", usage_fn=_usage(20.0))
    assert state == {"path": "/work", "free_gib": 20.0, "min_free_gib": 20.0, "ok": True}


def test_clone_lane_uses_shared_objects_sparse_data_and_finish_cleans(
    tmp_path: Path, fake_repo: Path
):
    ref_root = tmp_path / "ref"
    lane_root = tmp_path / "lanes"
    shared = oh.prepare_shared("okx", ref_root, mirror_src=str(fake_repo))
    assert (Path(shared["mirror"]) / "HEAD").exists()
    assert (Path(shared["shared_data"]) / "one.csv").is_file()

    before = _usage(100.0)
    res = oh.clone_lane(
        "okx", "lane-A", ref_root=ref_root, lane_root=lane_root,
        origin=str(fake_repo), min_free_gib=20.0, usage_fn=before,
    )
    dest = Path(res["dest"])
    assert dest.parent == lane_root
    assert (dest / "README.md").is_file()                 # 工作树可用
    assert (dest / "data" / "index" / "idx.json").is_file()
    data_file = dest / "data" / "market" / "one.csv"
    assert data_file.is_file() and not data_file.is_symlink()
    assert data_file.stat().st_ino == (Path(shared["shared_data"]) / "one.csv").stat().st_ino
    alternates = (dest / ".git" / "objects" / "info" / "alternates").read_text().strip()
    assert str(shared["mirror"]) in alternates            # objects 不是第三份副本
    assert not any((dest / ".git" / "objects" / "pack").glob("*.pack"))
    assert json.loads((dest / ".git" / oh.MARKER_NAME).read_text())["lane_id"] == "lane-A"
    assert subprocess.run(
        ["git", "-C", str(dest), "status", "--short"], capture_output=True, text=True
    ).stdout.strip() == ""
    assert res["free_after_gib"] == res["free_before_gib"]

    # 闸门生效：剩余不足时拒绝再开 lane，且不创建目录。
    with pytest.raises(oh.DiskSpaceBlocked):
        oh.clone_lane("okx", "lane-B", ref_root=ref_root, lane_root=lane_root,
                      origin=str(fake_repo), usage_fn=_usage(1.0))
    assert not (lane_root / "okx-lane-B").exists()

    out = oh.finish_lane("lane-A", ref_root=ref_root, lane_root=lane_root)
    assert out["removed"] is True and not dest.exists()
    assert json.loads((ref_root / oh.REGISTRY_NAME).read_text())["lanes"] == {}
    # 常驻/共享路径与源仓都没被删。
    assert fake_repo.is_dir() and Path(shared["mirror"]).is_dir()


def test_sweep_only_removes_registered_expired_lanes(tmp_path: Path, fake_repo: Path):
    ref_root = tmp_path / "ref"
    lane_root = tmp_path / "lanes"
    oh.prepare_shared("okx", ref_root, mirror_src=str(fake_repo))
    usage = _usage(100.0)
    oh.clone_lane("okx", "old", ref_root=ref_root, lane_root=lane_root,
                  origin=str(fake_repo), usage_fn=usage, now_fn=lambda: 1000.0)
    oh.clone_lane("okx", "fresh", ref_root=ref_root, lane_root=lane_root,
                  origin=str(fake_repo), usage_fn=usage, now_fn=lambda: 2000.0)
    # 未登记目录不可被 sweep 触碰。
    outsider = lane_root / "okx-keepme"
    outsider.mkdir(parents=True)
    (outsider / "file").write_text("keep")
    res = oh.sweep(ref_root=ref_root, lane_root=lane_root, max_age_s=500,
                   now_fn=lambda: 2100.0)
    assert res["removed"] == ["old"] and res["kept"] == ["fresh"]
    assert not (lane_root / "okx-old").exists()
    assert (lane_root / "okx-fresh").is_dir() and outsider.is_dir()


def test_bootstrap_sweeps_lanes_but_holds_no_disk_gate():
    cfg = el.LeaseConfig()
    code = el.build_bootstrap(cfg, "fake-token")
    compile(code, "<bootstrap>", "exec")
    # 2026-12-11 #43：20 GiB /work 门已下移到 lane 派发层（okx_hygiene.clone_lane），
    # 租约 bootstrap 不得再因 /work 余量拒绝整条租约。
    assert "okx_disk_preflight" not in code
    assert "OKX_WORK_DIR" not in code
    assert "OKX_MIN_FREE_GIB" not in code
    assert "disk_usage" not in code
    assert "__BRIDGE_DISK_PREFLIGHT__" not in code
    assert "BLOCKED" not in ct._BOOTSTRAP_TEMPLATE
    # 回收仍留在 bootstrap（无磁盘门）。
    assert "def okx_lane_sweep():" in code
    assert code.index("lane_sweep = okx_lane_sweep()") < code.index("node_version = expose_node()")
    assert "__BRIDGE_OKX_LANE_SWEEP__" in code


def test_safe_lane_dir_rejects_resident_repo_and_traversal(tmp_path: Path):
    root = tmp_path / "lanes"
    with pytest.raises(ValueError):
        oh._safe_lane_dir("/work/okx-p1query-merge", root)
    with pytest.raises(ValueError):
        oh._safe_lane_dir(root / "a" / "b", root)


def test_prepare_shared_rejects_cross_device_copy(tmp_path: Path, fake_repo: Path):
    """跨设备时 cp -al 必须报错，不允许静默做 11G 物理拷贝。"""
    def boom(cmd, **kwargs):
        if cmd[0] == "cp":
            return subprocess.CompletedProcess(cmd, 1, "", "cross-device link")
        return subprocess.run(cmd, **kwargs)

    with pytest.raises(RuntimeError, match="command failed"):
        oh.prepare_shared("okx", tmp_path / "ref2", mirror_src=str(fake_repo), runner=boom)
