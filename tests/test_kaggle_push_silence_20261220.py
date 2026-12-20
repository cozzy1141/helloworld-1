#!/usr/bin/env python3
"""Kaggle push silence regression (2026-12-20).

事故形态：账号里全是终态（lost/stopped）、live=0，控制器一轮既不 push 也不留
决策行。根因之一在相位门：``_stagger_gate`` 只在**完全没有租约记录**时才走
``cold_start``；全 lost 时 ``mine`` 非空，4h 整形硬底/相位仍会挡住 0→1 的首台
提交。错峰整形的职责是第 2 台起的节奏，水位以下（live=0）必须让位。

本文件钉住三件事：
1. F1 全 lost fixture：一轮必须出首台 push（或点名失败），且必须有
   ``kaggle_decision`` 决策行；
2. F2 已有在线台数时整形节奏不回归；
3. F3 6893 的缺失文件形态：点名确切路径、可恢复、不沉默不崩循环；
4. F4 预算耗尽时决策行必须点名 ``budget_exhausted`` 与下次时刻（沉默=bug）。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import kaggle_lease as kl  # noqa: E402
import test_kaggle_lease as base  # noqa: E402

T0 = base.T0
H = 3600


def _all_lost(ctrl, *, slots: int, pushed_at: float, retired_at: float) -> None:
    """把账号做成“全终态、live=0”的现场（不触发 kernel_error 诊断抓取）。"""
    account = ctrl.accounts[0]
    for slot in range(slots):
        rec = ctrl._start_lease(account, pushed_at, slot=slot)
        assert rec is not None
        ctrl._retire(ctrl.store.get(rec["id"]), "queue_timeout", retired_at, lost=True)


def test_all_lost_first_push_not_blocked_by_shaping_floor(tmp_path, capsys):
    """F1：全 lost 且最近一次提交在 4h 硬底内 → 仍必须尝试首台 push。"""
    account = base.make_account(tmp_path, max_concurrent=5)
    ctrl, api, _ = base.make_ctrl(tmp_path, [account])
    ctrl.cfg.stagger_queue_est_s = 5 * H
    now = T0 + 8 * H
    _all_lost(ctrl, slots=5, pushed_at=now - H, retired_at=now - H + 1)
    capsys.readouterr()
    before = len(api.pushed)

    snap = ctrl.reconcile(now=now)

    err = capsys.readouterr().err
    assert len(api.pushed) == before + 1, "全 lost 的首台 push 不得被 4h 整形硬底挡住"
    assert snap["started"] == 1
    assert "kaggle_decision" in err, f"每轮必须有决策行，实际 stderr: {err!r}"
    assert "action=push" in err and "account=balsercamps" in err


def test_existing_live_lease_still_paced(tmp_path):
    """F2：已有在线台数时，第 2 台起仍按整形节奏（不回归）。"""
    account = base.make_account(tmp_path, max_concurrent=5)
    ctrl, _, _ = base.make_ctrl(tmp_path, [account])
    now = T0 + 8 * H
    assert ctrl._start_lease(account, now - H, slot=0) is not None
    allowed, gate = ctrl._stagger_gate(account, 1, now)
    assert not allowed, "live>0 时 4h/相位硬底仍必须生效"
    assert gate["reason"] in {"phase_pace", "min_push_gap"}


def test_missing_bootstrap_is_named_and_recoverable(tmp_path, capsys):
    """F3：6893 路径缺失 → 日志/last_error 点名路径；补回文件后下一轮可恢复。"""
    ctrl, api, _ = base.make_ctrl(tmp_path)
    missing = tmp_path / "image-without-kaggle" / "bootstrap.py"
    ctrl.cfg.bootstrap_path = str(missing)
    ctrl.builder = kl.KernelBuilder(missing, root=tmp_path / "kernels")
    account = ctrl.accounts[0]

    assert ctrl._start_lease(account, T0) is None
    err = capsys.readouterr().err
    assert "push_failed" in err and "FileNotFoundError" in err
    assert str(missing) in err
    assert str(missing) in ctrl._last_error

    missing.parent.mkdir(parents=True)
    missing.write_text("# restored bootstrap\n")
    rec = ctrl._start_lease(account, T0 + 1)
    assert rec is not None, "文件补回后必须能恢复，不得永久沉默"
    assert api.pushed


def test_budget_exhausted_round_names_reason_and_next_at(tmp_path, capsys):
    """F4：预算耗尽（失败 push 也计数）时，决策行必须点名原因与下次时刻。"""
    account = base.make_account(tmp_path, max_concurrent=5, max_starts_per_day=1)
    ctrl, _, _ = base.make_ctrl(tmp_path, [account], max_starts=1)
    now = T0 + 8 * H
    _all_lost(ctrl, slots=1, pushed_at=now - 5 * H, retired_at=now - 5 * H + 1)
    capsys.readouterr()

    ctrl.reconcile(now=now)

    err = capsys.readouterr().err
    assert "kaggle_decision" in err, f"预算耗尽也不能沉默，实际 stderr: {err!r}"
    assert "reason=budget_exhausted" in err
    assert "next_at=" in err
