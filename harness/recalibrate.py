#!/usr/bin/env python3
"""SNT-4 模型回填/再标定（只读 + 影子先行，不改生产派发参数）。

消费 SNT-2 估计器产出的版本化参数表（h1-params-v{N}.json，与
``lease_params.SEED`` / ``estimate_params()`` 同构）+ survival JSONL
租约观测 + sessions 汇总 JSON（路径全部可注入），输出再标定报告
（Markdown + JSON，只出报告，不改任何生产参数）：

* H2 广义成本派发的危害惩罚 **Φ 新值**（现值 vs 新值 diff + 推导链）；
* RUL 护栏门槛（现行 S(H)>=0.5）、H3 接班分位数（现行 S(H)<0.8）；
* newsvendor 基荷目标（临界分位数 F*=Cu/(Cu+Co)，成本比可注入）；
* Young-Daly tau ≈ sqrt(2*C*M)，Kaggle 排队分布由 survival 记录的
  queue_s 经验分位数进入 tau 矩阵；
* 影子校准曲线（模型预测中断率 vs 实际分箱，偏差 >20% 标红并给出
  Φ 再标定建议——**只写进报告，绝不自动改参**）；
* 参数适配器：输出仿真器 params_v3 兼容结构。

手算核对：核心量（Φ/tau/newsvendor 临界分位）在报告与测试中以
「期望值 vs 模块实际输出」逐项对账，偏差超容差标红。

**上线纪律（写死在本模块 docstring）**：影子观察满 24h 后才允许进入
canary，且 canary 只开**单账号**；评估指标始终是**会话有效运行**
（effective session runtime），不是租约存活本身。本模块只读输入、
只写报告文件，影子先行，不碰生产派发/供给代码路径。

实现只用标准库（仓库 runtime 依赖 stdlib-first），生存函数直接复用
``lease_params`` 的纯函数，核心逻辑全部纯函数可单测、可回放。
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lease_params as lp  # noqa: E402

#: 校准红标阈值：|实际-预测|/预测 > 20% 且箱内样本 >= MIN_BIN_N。
CALIBRATION_RED_BIAS = 0.20
MIN_BIN_N = 5
#: 校准分箱数（按预测中断率排序后等频分箱）。
CALIBRATION_BINS = 10

#: 现行生产基线（任务简述口径，可注入覆盖）：
CURRENT_PHI = 1.0                 # H2 危害惩罚 Φ 现值（归一化权重）
CURRENT_RUL_GUARD = 0.5           # RUL 护栏 S(H)>=0.5
CURRENT_TAKEOVER = 0.8            # H3 接班触发 S(H)<0.8
P3_BASELINE_EFFECTIVE_MIN_PER_DAY = 16456.0  # P3 仿真有效吞吐基线（分钟/天）

#: 再标定量的钳制区间（防小样本飞出）。
PHI_SCALE_CLAMP = (0.5, 2.0)
RUL_GUARD_CLAMP = (0.3, 0.9)
TAKEOVER_CLAMP = (0.5, 0.95)

#: 默认可注入成本比（newsvendor）：缺货成本 Cu / 过剩成本 Co。
DEFAULT_COST_UNDERAGE = 3.0
DEFAULT_COST_OVERAGE = 1.0
#: 每次中断损失的有效分钟数默认值（可注入 --interrupt-cost-min）。
DEFAULT_INTERRUPT_COST_MIN = 14.5

SCHEMA_PARAMS_V3 = "params_v3"


# —— 薄 IO：三路输入全部路径可注入 ——


def load_params(path: str | Path) -> dict[str, Any]:
    """读取 SNT-2 版本化参数表（h1-params-v{N}.json）。"""
    with open(path, "r", encoding="utf-8") as fh:
        doc = json.load(fh)
    if not isinstance(doc, dict) or "providers" not in doc:
        raise ValueError(f"参数表缺少 providers 字段: {path}")
    return doc


def load_survival_jsonl(path: str | Path) -> list[dict[str, Any]]:
    """读取 survival JSONL（每行一条租约观测，字段容错归一）。"""
    records: list[dict[str, Any]] = []
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            rec.setdefault("provider", lp.normalize_provider(str(rec.get("backend", ""))))
            rec.setdefault("account", rec.get("account") or None)
            dur = rec.get("duration_s")
            if dur is None:
                dur = float(rec.get("ended_at", 0.0)) - float(rec.get("started_at", 0.0))
            rec["duration_s"] = max(0.0, float(dur))
            rec["died"] = str(rec.get("status", "")).lower() in ("lost", "died", "killed")
            rec["busy"] = bool(rec.get("busy", rec.get("idle", 0.0) == 0.0))
            records.append(rec)
    return records


def load_sessions(path: str | Path) -> dict[str, Any]:
    """读取 sessions 汇总 JSON（会话有效运行口径）。"""
    with open(path, "r", encoding="utf-8") as fh:
        doc = json.load(fh)
    if not isinstance(doc, dict):
        raise ValueError(f"sessions 汇总不是 JSON 对象: {path}")
    return doc


def _quantile_interp(sorted_qs: list[tuple[float, float]], q: float) -> float | None:
    """在 (分位点, 值) 点集上线性插值；q 越界返回边界值。"""
    pts = sorted((float(p), float(v)) for p, v in sorted_qs)
    if not pts:
        return None
    if q <= pts[0][0]:
        return pts[0][1]
    if q >= pts[-1][0]:
        return pts[-1][1]
    for (p0, v0), (p1, v1) in zip(pts, pts[1:]):
        if p0 <= q <= p1:
            if p1 == p0:
                return v0
            return v0 + (v1 - v0) * (q - p0) / (p1 - p0)
    return pts[-1][1]
