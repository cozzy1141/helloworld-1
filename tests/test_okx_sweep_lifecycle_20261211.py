#!/usr/bin/env python3
"""FIX-DISK-ROOT-20261211：OKX 清理跟上租约生命期 + lane 默认走 clone_lane。

覆盖四件事（全部离线、无真实大仓/无 sleep）：
1. 周期 sweep：只删登记且过期、带 marker 的 lane；未过期保留；
2. 磁盘压力（<25 GiB）：同一轮立即触发，告警 + 回收，且不传 lease_id 误删活跃 lane；
3. /work 下未登记、无 marker 的 okx-merge-* 只报告不删除；
4. monitor tick 真的把自包含维护 cell 发给 active 租约；任务书用法强制 clone_lane。
"""

from __future__ import annotations

import json
import re
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import okx_hygiene as oh  # noqa: E402
import scheduler as sch  # noqa: E402

NOW = 1_800_000_000.0
TTL = 6 * 3600


def _usage(free_gib: float):
    return lambda _path: SimpleNamespace(free=int(free_gib * 1024**3))


def _write_lane(
    tmp: Path, lane_id: str, created_at: float, *, lease_id: str = "", ttl_s: float = TTL
) -> Path:
    """造一个登记且带 marker 的隔离 clone（sweep 不关心里面是否真有 objects）。"""
    ref = tmp / "ref"
    lanes = tmp / "lanes"
    ref.mkdir(parents=True, exist_ok=True)
    dest = lanes / ("okx-" + lane_id)
    (dest / ".git").mkdir(parents=True, exist_ok=True)
    (dest / "README.md").write_text("lane " + lane_id)
    marker = {
        "kind": "okx-lane-hygiene",
        "repo": "okx",
        "lane_id": lane_id,
        "lease_id": lease_id,
        "created_at": created_at,
        "ttl_s": ttl_s,
        "dest": str(dest),
    }
    (dest / ".git" / oh.MARKER_NAME).write_text(json.dumps(marker))
    reg = ref / oh.REGISTRY_NAME
    doc = json.loads(reg.read_text()) if reg.exists() else {"version": 1, "lanes": {}}
    doc["lanes"][lane_id] = marker
    reg.write_text(json.dumps(doc))
    return dest


def _cfg(tmp: Path, **kw):
    defaults = dict(
        bridge_url="https://colab.example/dl/bridge/deadbeef",
        bridge_sha256="deadbeef",
        ttl_s=3600,
        monitor_interval_s=0.02,
        sync_workspace=False,
        workspace_src_root=str(tmp),
        okx_sweep_interval_s=0.05,
        okx_sweep_timeout_s=5,
    )
    defaults.update(kw)
    return el.LeaseConfig(**defaults)


class FakeRT:
    """够跑 create + monitor 的最小 runtime；维护 cell 返回假 marker。"""

    def __init__(self):
        self.execs: list[str] = []
        self.report = {
            "trigger": "pressure",
            "pressure": True,
            "removed_count": 2,
            "kept_count": 1,
            "freed_gib": 24.0,
            "free_gib": 24.5,
            "unregistered_count": 1,
            "pressure_free_gib": 25.0,
        }

    def allocate(self, token, accelerator, notebook_hash=None):
        return {"endpoint": "m-s-test", "proxy_url": "https://proxy.invalid", "proxy_token": "p"}

    def allocate_existing(self, token, accelerator, notebook_hash=None, *, endpoint=""):
        return {}

    def start_keepalive(self, token, endpoint):
        return threading.Event()

    def create_session(self, proxy_url, proxy_token):
        return "kernel-1"

    def execute_code(
        self, proxy_url, proxy_token, kernel_id, code, *, timeout, access_token, endpoint
    ):
        self.execs.append(code)
        if "__BRIDGE_PROBE__" in code:
            return '__BRIDGE_PROBE__ {"alive": true}', "", 0
        if oh.SWEEP_MARKER in code:
            return (
                "OKX-DISK-PRESSURE ALERT: fake\n"
                + oh.SWEEP_MARKER + " " + json.dumps(self.report)
            ), "", 0
        return "__BRIDGE_PID__ 4242\n__BRIDGE_BOOTSTRAP__ ok\n", "", 0

    def unassign(self, token, endpoint):
        pass


def _mgr(tmp: Path, cfg):
    cred = tmp / "newapi" / ".secrets" / "git-credentials"
    cred.parent.mkdir(parents=True, exist_ok=True)
    cred.write_text("https://sentinel:sentinel@github.com\n")
    store = sch.StateStore(tmp / "state.json")
    rt = FakeRT()
    mgr = el.LeaseManager(
        store,
        token_for=lambda slug: "token",
        relay_token="relay-token",
        config=cfg,
        allocate=rt.allocate,
        start_keepalive=rt.start_keepalive,
        create_session=rt.create_session,
        execute_code=rt.execute_code,
        unassign=rt.unassign,
        allocate_existing=rt.allocate_existing,
    )
    return mgr, rt


def test_periodic_sweep_removes_expired_keeps_fresh(tmp_path: Path):
    old = _write_lane(tmp_path, "old", NOW - TTL - 60)
    fresh = _write_lane(tmp_path, "fresh", NOW - 60)
    logs: list[str] = []
    report = oh.maintenance_sweep(
        ref_root=tmp_path / "ref",
        lane_root=tmp_path / "lanes",
        work_root=tmp_path,
        usage_fn=_usage(100.0),
        now_fn=lambda: NOW,
        log_fn=logs.append,
    )
    assert report["trigger"] == "periodic" and report["pressure"] is False
    assert report["removed"] == ["old"] and report["kept"] == ["fresh"]
    assert report["removed_count"] == 1 and report["freed_gib"] == 0.0
    assert report["free_gib"] == 100.0
    assert not old.exists() and fresh.is_dir()
    assert any(
        line.startswith(oh.SWEEP_LOG + " trigger=periodic removed=1 kept=1")
        for line in logs
    )
    registry = json.loads((tmp_path / "ref" / oh.REGISTRY_NAME).read_text())["lanes"]
    assert set(registry) == {"fresh"}


def test_pressure_trigger_sweeps_immediately_and_never_deletes_active_lease_lanes(
    tmp_path: Path, monkeypatch
):
    expired = _write_lane(tmp_path, "dead", NOW - TTL - 60, lease_id="lease-1")
    active = _write_lane(tmp_path, "alive", NOW - 60, lease_id="lease-1")
    seen: list[dict] = []
    original = oh.sweep

    def spy(**kwargs):
        seen.append(kwargs)
        return original(**kwargs)

    monkeypatch.setattr(oh, "sweep", spy)
    logs: list[str] = []
    report = oh.maintenance_sweep(
        ref_root=tmp_path / "ref",
        lane_root=tmp_path / "lanes",
        work_root=tmp_path,
        pressure_free_gib=25.0,
        usage_fn=_usage(24.5),
        now_fn=lambda: NOW,
        log_fn=logs.append,
    )
    assert report["trigger"] == "pressure" and report["pressure"] is True
    assert report["removed"] == ["dead"] and report["kept"] == ["alive"]
    assert not expired.exists() and active.is_dir()
    # 周期/压力维护绝不传 lease_id：sweep 的 mine 分支会连活跃 lane 一起删。
    assert seen and all(not kw.get("lease_id") for kw in seen)
    assert any(line.startswith(oh.PRESSURE_LOG + " ALERT:") for line in logs)
    assert any("trigger=pressure removed=1" in line for line in logs)


def test_unregistered_legacy_clone_is_reported_not_deleted(tmp_path: Path):
    _write_lane(tmp_path, "expired", NOW - TTL - 60)
    legacy = tmp_path / "okx-merge-leftover"
    (legacy / ".git").mkdir(parents=True)
    (legacy / "full-data").write_text("do not touch")
    logs: list[str] = []
    report = oh.maintenance_sweep(
        ref_root=tmp_path / "ref",
        lane_root=tmp_path / "lanes",
        work_root=tmp_path,
        usage_fn=_usage(100.0),
        now_fn=lambda: NOW,
        log_fn=logs.append,
    )
    assert str(legacy) in report["unregistered"]
    assert report["unregistered_count"] == 1
    assert legacy.is_dir() and (legacy / "full-data").is_file()
    assert any(line.startswith(oh.UNREGISTERED_LOG + " ALERT:") for line in logs)
    # 登记且过期的 clone 仍正常回收，未登记目录不影响清理。
    assert report["removed"] == ["expired"]


def test_maintenance_code_cell_is_self_contained_and_runs_pressure_sweep(
    tmp_path: Path, monkeypatch, capsys
):
    # cell 用真实 time.time()；造一个相对当前时间确实过期的 lane。
    _write_lane(tmp_path, "cell-expired", time.time() - 10)
    legacy = tmp_path / "okx-merge-unregistered"
    legacy.mkdir()
    monkeypatch.setattr(shutil, "disk_usage", _usage(10.0))
    code = oh.maintenance_code(
        ref_root=tmp_path / "ref",
        lane_root=tmp_path / "lanes",
        work_root=tmp_path,
        pressure_free_gib=25.0,
        max_age_s=0.0,
    )
    compile(code, "<maintenance-cell>", "exec")
    exec(code, {})  # noqa: S102 — 受控生成的 cell，无外部输入
    out = capsys.readouterr().out
    lines = [line for line in out.splitlines() if line.startswith(oh.SWEEP_MARKER + " ")]
    assert len(lines) == 1
    report = json.loads(lines[0].split(" ", 1)[1])
    assert report["trigger"] == "pressure" and report["removed_count"] == 1
    assert report["unregistered"] == [str(legacy)]
    assert not (tmp_path / "lanes" / "okx-cell-expired").exists() and legacy.is_dir()
    assert oh.PRESSURE_LOG in out and oh.SWEEP_LOG in out


def test_monitor_loop_sends_okx_sweep_and_records_report(tmp_path: Path):
    mgr, rt = _mgr(tmp_path, _cfg(tmp_path))
    try:
        lease = mgr.create("primary", async_=False)
        thread = threading.Thread(target=mgr._monitor_loop, daemon=True)
        thread.start()
        # 发 cell 与记状态是两步：FakeRT 一进 execute_code 就把 cell 记进 execs，
        # 而 worker 要等 execute_code 返回后才在 finally 里写 okx_sweeps /
        # last_okx_sweep_at。只看 execs 会出现“cell 已发、状态未落盘”的窗口
        # （负载高时稳定复现 assert 0 >= 1），因此等“两步都完成”这个条件。
        deadline = time.monotonic() + 5
        sweeps: list[str] = []
        rec: dict = {}
        while time.monotonic() < deadline:
            sweeps = [c for c in rt.execs if oh.SWEEP_MARKER in c]
            rec = mgr.get(lease["id"]) or {}
            if (
                sweeps
                and int(rec.get("okx_sweeps") or 0) >= 1
                and float(rec.get("last_okx_sweep_at") or 0) > 0
            ):
                break
            time.sleep(0.01)
        assert sweeps, "monitor 循环应给 active 租约发 OKX 卫生维护 cell"
        code = sweeps[0]
        assert "maintenance_sweep" in code and "base64.b64decode" in code
        assert int(rec.get("okx_sweeps") or 0) >= 1, (
            "sweep cell 执行完后 monitor 应把 okx_sweeps 记进租约记录"
        )
        assert float(rec.get("last_okx_sweep_at") or 0) > 0
    finally:
        mgr.shutdown()


def test_okx_sweep_can_be_disabled_without_touching_other_maintenance(tmp_path: Path):
    mgr, rt = _mgr(tmp_path, _cfg(tmp_path, okx_sweep=False))
    try:
        mgr.create("primary", async_=False)
        thread = threading.Thread(target=mgr._monitor_loop, daemon=True)
        thread.start()
        time.sleep(0.25)
        assert not [c for c in rt.execs if oh.SWEEP_MARKER in c]
    finally:
        mgr.shutdown()


def test_lane_instructions_and_docs_force_clone_lane():
    text = oh.lane_instructions("disk-root-20261211", "feat/disk-root-20261211",
                                lease_id="lease-1")
    assert "clone_lane(" in text and "finish_lane(" in text
    assert "credential.helper='store --file=/work/gitcred-stage/.git-credentials'" in text
    assert "lane_id='disk-root-20261211'" in text
    assert "branch='feat/disk-root-20261211'" in text and "lease_id='lease-1'" in text
    # 注释里说明“禁止手写”，实际可执行行里绝不能出现 git clone。
    assert not re.search(r"^\s*git clone ", text, re.M)

    doc = (ROOT / "docs" / "OKX-LANE-CHECKOUT.md").read_text()
    assert "clone_lane()" in doc and "finish_lane()" in doc
    assert "lane-instructions" in doc
    assert "store --file=/work/gitcred-stage/.git-credentials" in doc
    assert not re.search(r"^\s*git clone ", doc, re.M)


def test_defaults_are_pressure_25gib_and_interval_60s():
    assert oh.DEFAULT_PRESSURE_FREE_GIB == 25.0
    assert el.OKX_SWEEP_PRESSURE_FREE_GIB == 25.0
    assert el.OKX_SWEEP_INTERVAL_S == 60.0
    assert el.LeaseConfig().okx_sweep is True
