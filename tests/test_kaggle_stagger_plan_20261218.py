#!/usr/bin/env python3
"""PLAN 参数验收（离线、不触网、不读 token）。

PLAN 目标与本文件逐项对应：
1. 在线目标 3（3 online）+ 2 槽接班（2 successor slots）→ 账号总并发票数 5；
2. successor lead 5.2h（18720s，锚 drain_at，含自适应下限）；
3. 提交整形 ≤1 台/4h（相邻提交硬底/相位间隔不得短于 4h = 14400s）。

旧 main 的 lead 下限/配置是 4h、相位间隔是 (12h+5h)/5=3.4h、硬底 30min，
所以本文件在修复前应失败（FAIL_TO_PASS）。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import kaggle_lease as kl  # noqa: E402
import test_kaggle_lease as base  # noqa: E402

T0 = base.T0
PLAN_LEAD_S = int(5.2 * 3600)  # 18720
PLAN_SHAPING_GAP_S = 4 * 3600  # 14400


def test_plan_lead_is_5_2h_and_config_reconciled():
    assert kl.SUCCESSOR_LEAD_MIN_S == PLAN_LEAD_S
    assert kl.DEFAULT_SUCCESSOR_LEAD_S == PLAN_LEAD_S
    assert kl.DEFAULT_SUCCESSOR_LEAD_ALERT_HORIZON_S == PLAN_LEAD_S
    # 历史 4h 配置不得把下限拉回去，非数值/0 回落也是 5.2h。
    assert kl.clamp_successor_lead_s(4 * 3600) == PLAN_LEAD_S
    assert kl.clamp_successor_lead_s(0) == PLAN_LEAD_S
    assert kl.clamp_successor_lead_s("bogus") == PLAN_LEAD_S
    lead, detail = kl.adaptive_successor_lead_s(PLAN_LEAD_S, [])
    assert lead == PLAN_LEAD_S and detail["min_s"] == PLAN_LEAD_S
    # p95 + margin 高于下限时仍自适应抬升。
    lead, _ = kl.adaptive_successor_lead_s(
        PLAN_LEAD_S, [int(5.4 * 3600)] * kl.QUEUE_LATENCY_MIN_SAMPLES
    )
    assert lead == int(5.4 * 3600) + kl.DEFAULT_SUCCESSOR_LEAD_MARGIN_S

    acct_cfg = json.loads((ROOT / "harness" / "kaggle-accounts.json").read_text())
    lease = acct_cfg["lease"]
    assert lease["successor_lead_s"] == PLAN_LEAD_S
    assert lease["successor_lead_min_s"] == PLAN_LEAD_S
    assert lease["successor_lead_alert_horizon_s"] == PLAN_LEAD_S


def test_plan_online_target_3_plus_two_successor_slots():
    assert kl.DEFAULT_ONLINE_TARGET == 3
    assert kl.DEFAULT_SUCCESSOR_SLOTS == 2
    assert kl.DEFAULT_MAX_CONCURRENT == 5
    assert kl.DEFAULT_MAX_CONCURRENT == kl.DEFAULT_ONLINE_TARGET + kl.DEFAULT_SUCCESSOR_SLOTS
    acct_cfg = json.loads((ROOT / "harness" / "kaggle-accounts.json").read_text())
    enabled = [a for a in acct_cfg["accounts"] if a.get("enabled")]
    assert enabled and all(int(a["max_concurrent"]) == 5 for a in enabled)


def test_plan_submission_shaping_at_most_one_per_4h():
    assert kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S == PLAN_SHAPING_GAP_S
    assert kl.DEFAULT_STAGGER_MIN_INTERVAL_S == PLAN_SHAPING_GAP_S
    iv = kl.stagger_interval_s(5, kl.SESSION_MAX_S, kl.DEFAULT_STAGGER_QUEUE_EST_S)
    assert iv >= PLAN_SHAPING_GAP_S
    assert iv == PLAN_SHAPING_GAP_S  # (12h+5h)/5=3.4h 被 4h shaping 下限托住
    acct_cfg = json.loads((ROOT / "harness" / "kaggle-accounts.json").read_text())
    assert acct_cfg["lease"]["stagger_min_push_gap_s"] == PLAN_SHAPING_GAP_S


def test_plan_phase_gate_blocks_second_push_before_4h(tmp_path):
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, _api, _ = base.make_ctrl(tmp_path, [acct])
    assert ctrl._start_lease(acct, T0, slot=0) is not None
    # 3.9h 后：旧相位 3.4h 已放行，新 shaping 4h 必须仍挡住。
    allowed, gate = ctrl._stagger_gate(acct, 1, T0 + int(3.9 * 3600))
    assert not allowed
    assert gate["reason"] in ("phase_pace", "min_push_gap")
    assert int(gate["next_allowed_at"]) >= int(T0 + PLAN_SHAPING_GAP_S)
    # 满 4h 后放行。
    allowed, _gate = ctrl._stagger_gate(acct, 1, T0 + PLAN_SHAPING_GAP_S)
    assert allowed
