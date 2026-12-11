#!/usr/bin/env python3
"""OKX /work 磁盘闸门的层级回归（2026-12-11 #43）。

现场：2026-12-11 04:53 CST 租约 6d4a36ed547b bootstrap 失败，
``__BRIDGE_ERROR__ BLOCKED: /work 可用 14.08 GiB < 20.00 GiB，拒绝启动 OKX lane``。
根因不是阈值，而是门放错层：20 GiB 门只该拦 OKX lane，却在租约 bootstrap
无条件执行；非 OKX lane 复用 runtime / 残留克隆导致 /work 偏小时被整条拒掉。

本文件锁死四件事：
1. 租约 bootstrap 模板/渲染结果不再有磁盘门，也不调用 ``shutil.disk_usage``；
2. mock 出很小的 /work（14.08 GiB）时，bootstrap 的预 node 运行段仍能跑完，
   不输出 ``__BRIDGE_ERROR__`` / ``BLOCKED``、不探测磁盘；
3. OKX lane 派发层 ``okx_hygiene.clone_lane`` 仍执行同一 20 GiB 门（阈值不变）；
4. 非 OKX lane 不经过该派发入口，因此不会被 /work 余量误拒。
"""

from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402
import okx_hygiene as oh  # noqa: E402

#: 与 2026-12-11 04:53 现场一致的 /work 余量。
SMALL_FREE_GIB = 14.08


def _usage(free_gib: float):
    return lambda _path: SimpleNamespace(free=int(free_gib * 1024**3))


def _rendered_bootstrap() -> str:
    return el.build_bootstrap(el.LeaseConfig(), "fake-token")


def _pre_node_runtime_block(code: str) -> str:
    """bootstrap 里 ``assert_cpu()`` 之后、``expose_node()`` 之前的顶层运行段。

    这正是原先执行 ``disk_preflight = okx_disk_preflight()`` 的位置。只抽运行段
    执行，不跑 assert_cpu（与平台相关）也不跑后续下载/bridge 启动。
    """
    marker = "assert_cpu()\n"
    start = code.index(marker) + len(marker)
    end = code.index("node_version = expose_node()")
    return code[start:end]


def test_bootstrap_template_holds_no_disk_gate():
    """租约 bootstrap 不得再出现任何 /work 磁盘门或探测。"""
    code = _rendered_bootstrap()
    assert "okx_disk_preflight" not in code
    assert "disk_usage" not in code
    assert "__BRIDGE_DISK_PREFLIGHT__" not in code
    assert "BLOCKED" not in ct._BOOTSTRAP_TEMPLATE
    compile(code, "<bootstrap>", "exec")
    # 回收留在这里（与磁盘门无关）。
    assert "def okx_lane_sweep():" in code
    assert "lane_sweep = okx_lane_sweep()" in code


def test_non_okx_bootstrap_survives_tiny_work(monkeypatch, capsys):
    """mock /work=14.08 GiB：bootstrap 预 node 段不被拒，也不探测磁盘。"""
    calls: list[str] = []

    def fake_disk_usage(path):
        calls.append(str(path))
        return SimpleNamespace(free=int(SMALL_FREE_GIB * 1024**3))

    monkeypatch.setattr(shutil, "disk_usage", fake_disk_usage)

    code = _rendered_bootstrap()
    block = _pre_node_runtime_block(code)
    ns = {
        "json": json,
        "okx_lane_sweep": lambda: {"removed": [], "kept": [], "reason": "stub"},
    }
    exec(block, ns)  # noqa: S102 — 受控模板运行段，非外部输入

    out = capsys.readouterr().out
    assert "__BRIDGE_ERROR__" not in out
    assert "BLOCKED" not in out
    assert calls == []  # 门已离开 bootstrap：根本不探测 /work
    assert ns["lane_sweep"]["reason"] == "stub"


def test_okx_dispatch_gate_still_blocks_tiny_work(tmp_path: Path):
    """OKX lane 派发层门仍在，阈值不变（<20 GiB 拒绝，且不创建 lane 目录）。"""
    assert oh.DEFAULT_MIN_FREE_GIB == 20.0

    with pytest.raises(oh.DiskSpaceBlocked, match="BLOCKED"):
        oh.clone_lane(
            "okx",
            "tiny",
            ref_root=tmp_path / "ref",
            lane_root=tmp_path / "lanes",
            origin=str(tmp_path / "origin"),
            usage_fn=_usage(SMALL_FREE_GIB),
        )
    # 门在 prepare/clone 之前：没有建出任何 lane 目录。
    assert not (tmp_path / "lanes").exists()
    assert not (tmp_path / "ref").exists()


def test_okx_dispatch_gate_threshold_unchanged():
    """20 GiB 整仍在边界上通过；19.99 GiB 仍拒绝。"""
    assert oh.check_free_space("/work", usage_fn=_usage(20.0))["ok"] is True
    with pytest.raises(oh.DiskSpaceBlocked):
        oh.check_free_space("/work", usage_fn=_usage(19.99))
