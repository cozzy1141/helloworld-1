#!/usr/bin/env python3
"""okx_disk_preflight 在 /work 缺失时的回归测试（2026-12-10）。

回归现场：68f983e 的闸门直接 ``shutil.disk_usage("/work")``，新租约上
/work 还没创建 → FileNotFoundError 被当成“探测失败” → ``fail()``
→ ``SystemExit(1)``，bootstrap 数秒内死亡（95bafcb7a11e / 266745ce6e4d）。

因此这里锁死三条确定性行为：
1. 路径不存在 → 跳过（skipped=True），绝不抛错/退出；
2. 路径存在且余量充足 → 通过（skipped=False）；
3. 路径存在但余量不足 → 明确 ``BLOCKED`` 退出（原有行为不变）。

全部用注入的 ``usage_fn`` / 临时目录，不依赖真实 /work 与真实余量，
也不触发任何网络或 clone。
"""

from __future__ import annotations

import ast
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
import sys

sys.path.insert(0, str(ROOT / "harness"))

import colab_templates as ct  # noqa: E402
import executor_lease as el  # noqa: E402

PREFLIGHT = "okx_disk_preflight"


def _rendered_code() -> str:
    """用生产路径渲染 bootstrap（与真实租约同一模板 + 同一替换数据）。"""
    return el.build_bootstrap(el.LeaseConfig(), "fake-token")


def _preflight_fn():
    """从渲染后的 bootstrap 里抽出 fail/okx_disk_preflight 并 exec 成可调用对象。

    只执行这两个函数定义，绝不在测试进程里跑 bootstrap 的顶层代码。
    """
    code = _rendered_code()
    tree = ast.parse(code)
    wanted = {"fail", PREFLIGHT}
    segments = {}
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name in wanted:
            segment = ast.get_source_segment(code, node)
            assert segment, "无法抽取 %s 源码" % node.name
            segments[node.name] = segment
    assert set(segments) == wanted, "渲染后的 bootstrap 缺少 %s" % (wanted - set(segments))

    ns: dict[str, object] = {
        "shutil": shutil,
        "OKX_MIN_FREE_GIB": 20.0,
        "OKX_WORK_DIR": "/work",
    }
    exec(segments["fail"] + "\n\n" + segments[PREFLIGHT], ns)  # noqa: S102 - 受控模板源码
    return ns[PREFLIGHT]


def _usage(free_gib: float):
    return lambda _path: SimpleNamespace(free=int(free_gib * 1024**3))


def test_work_missing_skips_without_killing_bootstrap(tmp_path: Path, capsys):
    """回归点：/work 不存在时必须跳过，返回 skipped=True 且不抛 SystemExit。"""
    missing = tmp_path / "work-not-created-yet"
    assert not missing.exists()

    state = _preflight_fn()(path=missing)  # 默认 usage_fn=真实 shutil.disk_usage

    assert state["skipped"] is True
    assert state["ok"] is True
    assert state["free_gib"] is None
    assert state["reason"] == "path-missing"
    assert str(missing) == state["path"]
    out = capsys.readouterr().out
    assert "__BRIDGE_INFO__" in out and "跳过" in out
    assert "__BRIDGE_ERROR__" not in out


def test_work_missing_via_usage_fn_skips_too(tmp_path: Path, capsys):
    """无论路径探测以哪种方式报“不存在”，都走跳过分支。"""

    def boom(_path):
        raise FileNotFoundError(2, "No such file or directory", str(tmp_path / "work"))

    state = _preflight_fn()(path=tmp_path / "work", usage_fn=boom)
    assert state["skipped"] is True and state["ok"] is True
    assert "__BRIDGE_ERROR__" not in capsys.readouterr().out


def test_work_present_with_enough_space_passes(tmp_path: Path):
    """路径存在、余量 >=20 GiB：通过且不标记 skipped。"""
    work = tmp_path / "work"
    work.mkdir()

    state = _preflight_fn()(path=work, usage_fn=_usage(100.0))

    assert state == {
        "path": str(work),
        "free_gib": 100.0,
        "min_free_gib": 20.0,
        "ok": True,
        "skipped": False,
    }


def test_work_present_but_insufficient_space_still_blocks(tmp_path: Path, capsys):
    """原有行为不变：余量不足必须明确 BLOCKED，并以非零退出码终止。"""
    work = tmp_path / "work"
    work.mkdir()

    with pytest.raises(SystemExit) as excinfo:
        _preflight_fn()(path=work, usage_fn=_usage(1.0))
    assert excinfo.value.code == 1
    out = capsys.readouterr().out
    assert "__BRIDGE_ERROR__" in out and "BLOCKED" in out
    assert "20.00 GiB" in out


def test_other_oserror_still_blocks(tmp_path: Path, capsys):
    """非“不存在”的探测错误保持原语义：仍是 BLOCKED，不静默放行。"""
    work = tmp_path / "work"
    work.mkdir()

    def denied(_path):
        raise PermissionError(13, "Permission denied", str(work))

    with pytest.raises(SystemExit) as excinfo:
        _preflight_fn()(path=work, usage_fn=denied)
    assert excinfo.value.code == 1
    assert "BLOCKED" in capsys.readouterr().out


def test_default_path_and_bootstrap_call_unchanged():
    """模板默认探测 /work，bootstrap 仍在任何 clone/下载之前无参调用它。"""
    code = _rendered_code()
    assert 'OKX_WORK_DIR = "/work"' in ct._BOOTSTRAP_TEMPLATE
    assert "def %s(path=OKX_WORK_DIR, usage_fn=None):" % PREFLIGHT in code
    assert "disk_preflight = %s()" % PREFLIGHT in code
    assert code.index("disk_preflight = %s()" % PREFLIGHT) < code.index("node_version = expose_node()")
    compile(code, "<bootstrap>", "exec")


def test_rendered_preflight_runs_against_real_filesystem(tmp_path: Path):
    """真实 shutil.disk_usage + 真实存在的临时目录：必须真检查、不误判 skipped。"""
    work = tmp_path / "work"
    work.mkdir()

    state = _preflight_fn()(path=work)
    assert state["skipped"] is False
    assert state["ok"] is True
    assert state["free_gib"] > 0
