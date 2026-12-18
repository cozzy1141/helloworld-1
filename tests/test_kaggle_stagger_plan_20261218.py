#!/usr/bin/env python3
"""PLAN 参数自洽性验收（离线、不触网、不读 token）。

2026-12-18 对账后的目标：
1. 在线目标 3（3 online）+ 2 槽接班（2 successor slots）→ 账号总并发票数 5；
2. successor lead 5.2h（18720s，锚 drain_at，含自适应下限）；
3. 提交相位间隔由生命周期/槽数导出：(12h+5h)/5 = 3.4h (12240s)；
   2026-12-18 二次裁定（KAGGLE-SHAPING-PUSHGAP）：生产提交硬底改为
   4h (14400s)，即“滚动 4h 内至多提交 1 台”。有效 shaping 间隔 =
   max(相位, 4h) = 4h；72h 真 reconcile 仿真验证 min online=3、空窗 0、
   同 tick 替换<=1、滚动 4h 提交<=1。取舍：4h 硬底使 3.9h queue 场景
   只轮转 4/5 槽，第 5 槽作为补位备用（resident floor 防 lead_reserved 饿死）。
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
PLAN_PHASE_S = int((12 * 3600 + 5 * 3600) / 5)  # 12240, 3.4h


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


def test_plan_shaping_interval_is_self_consistent_with_online_target_3():
    # PLAN 提交间距口径：滚动 4h 内 <=1 台。相位仍按生命周期导出 (12h+5h)/5=3.4h
    # 供审计，但生产有效 shaping 间隔由 4h 硬底托住：max(相位, 4h)=4h。
    assert kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S == 4 * 3600
    assert kl.DEFAULT_STAGGER_MIN_INTERVAL_S == 0
    iv = kl.stagger_interval_s(5, kl.SESSION_MAX_S, kl.DEFAULT_STAGGER_QUEUE_EST_S)
    assert iv == PLAN_PHASE_S
    assert max(iv, kl.DEFAULT_STAGGER_MIN_PUSH_GAP_S) == 4 * 3600
    acct_cfg = json.loads((ROOT / "harness" / "kaggle-accounts.json").read_text())
    assert acct_cfg["lease"]["stagger_min_push_gap_s"] == 4 * 3600


def test_plan_phase_gate_blocks_second_push_before_phase_interval(tmp_path):
    acct = base.make_account(tmp_path, max_concurrent=5)
    ctrl, _api, _ = base.make_ctrl(tmp_path, [acct])
    assert ctrl._start_lease(acct, T0, slot=0) is not None
    # 3.3h：未满 4h 硬底，必须挡住；下一次实际可推 >= T0+4h。
    allowed, gate = ctrl._stagger_gate(acct, 1, T0 + int(3.3 * 3600))
    assert not allowed
    assert gate["reason"] in ("phase_pace", "min_push_gap")
    assert int(gate["next_allowed_at"]) >= int(T0 + 4 * 3600)
    assert gate["effective_interval_s"] == 4 * 3600
    # 相位 3.4h 已满但未满 4h 硬底：仍须挡住并报 min_push_gap。
    allowed, gate = ctrl._stagger_gate(acct, 1, T0 + PLAN_PHASE_S)
    assert not allowed and gate["reason"] == "min_push_gap", gate
    assert int(gate["next_allowed_at"]) == int(T0 + 4 * 3600)
    # 满 4h 后放行。
    allowed, gate = ctrl._stagger_gate(acct, 1, T0 + 4 * 3600)
    assert allowed and gate["reason"] == "phase_due", gate
