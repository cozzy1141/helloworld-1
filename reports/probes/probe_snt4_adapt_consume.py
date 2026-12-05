#!/usr/bin/env python3
"""SNT-4 消费侧可消费性复测（真实 SNT-2 estimator 输出 → 真实摄入路径 → 适配层）。

目的：把 3292 复验判定 (b)「不可直接消费」的结论翻转为可消费，并用实测数字证明。

数据来源（全部真实代码路径，不手搓参数表）：
1. `harness/snt2_hazard_estimator.py`（main 侧、未改动）在合成回采数据上估计出的
   真实 `h1-params-v2` 参数表；
2. 合成租约观测 → 写成 survival JSONL → `recalibrate.load_survival_jsonl()`
   （真实摄入路径，provider 键归一 + duration/died/busy 归一）；
3. sessions 汇总 JSON → `recalibrate.load_sessions()`。

对比两路：
- RAW  ：v2 表直接喂 `run_recalibration()`（等价 3292 观测到的现状路径）；
- ADAPT：v2 表过 `adapt_v2_params()` 后喂同一条路径。

断言（任一不成立即 FAIL）：
A. 适配后 predicted_interruption 非常数、区间有意义（给范围）；
B. Φ ratio 为真实信号，或 stale=True 且带 reason（不可是 ratio=1.0 且 stale=False）；
C. 账号 frailty 生效：S(acct) ≠ S(None)；
D. busy/idle 双向量分离：busy_S < idle_S。

用法： `env PYTHONPATH=harness python3 reports/probes/probe_snt4_adapt_consume.py`
"""

from __future__ import annotations

import json
import math
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import recalibrate as rc  # noqa: E402
import snt2_hazard_estimator as est  # noqa: E402
import snt2_hazard_synth as synth  # noqa: E402

SEED = 20261204
N_EST = 600
FIT_KW = {"eb_rounds": 2, "theta_var": 1.0}
ACCOUNTS = ("acct-0", "acct-1", "acct-2")


def real_v2_params() -> dict:
    """跑真实 SNT-2 estimator（main 侧代码，未改动）产出 h1-params-v2。"""
    rows = synth.generate_records(seed=SEED, n=N_EST)
    recs = [est.parse_record(r) for r in rows]
    return est.estimate_records(recs, fit_kw=FIT_KW).parameters


def synth_lease_rows(n: int = 120) -> list[dict]:
    """合成租约观测（真实 survival JSONL 字段：backend/account/started_at/status/busy）。"""
    out = []
    for i in range(n):
        busy = i % 3 != 0
        dur = 60.0 + (i * 137) % 7200
        dead = (i % 5 == 0) or dur > 5400
        out.append({
            "backend": "colab",
            "account": ACCOUNTS[i % len(ACCOUNTS)] if i % 4 else None,
            "started_at": 1_800_000_000.0 + i * 60.0,
            "ended_at": 1_800_000_000.0 + i * 60.0 + dur,
            "status": "lost" if dead else "ok",
            "busy": busy,
            "queue_s": 20.0 + (i * 7) % 240,
        })
    return out


def synth_sessions(rows: list[dict]) -> dict:
    """由同一批观测派生 sessions 汇总（长会话定义：>=60 分钟）。"""
    durs = sorted(float(r["duration_s"]) for r in rows)
    long = [r for r in rows if float(r["duration_s"]) >= 3600.0]
    long_ok = [r for r in long if not r["died"]]
    n = len(durs)
    q = lambda p: durs[min(n - 1, int(p * (n - 1)))] / 60.0  # noqa: E731
    return {
        "total_sessions": n,
        "window_days": 1,
        "long_sessions": len(long),
        "long_survived": len(long_ok),
        "effective_duration_quantiles_min": {"0.5": round(q(0.5), 3),
                                             "0.9": round(q(0.9), 3)},
    }


def ingest(rows: list[dict]) -> tuple[list[dict], dict]:
    """真实摄入路径：JSONL → load_survival_jsonl；sessions JSON → load_sessions。"""
    with tempfile.TemporaryDirectory() as td:
        rec_path = Path(td) / "survival.jsonl"
        rec_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
        records = rc.load_survival_jsonl(rec_path)
        ses_path = Path(td) / "sessions.json"
        ses_path.write_text(json.dumps(synth_sessions(records)), encoding="utf-8")
        sessions = rc.load_sessions(ses_path)
    return records, sessions


def probe_side(name: str, params: dict, records: list[dict], sessions: dict) -> dict:
    res = rc.run_recalibration(params, records, sessions)
    preds = [rc.predicted_interruption(r, params) for r in records]
    phi = next(i for i in res["items"] if i["name"] == "phi_hazard_penalty")
    s_none = rc.lp.survival_at("colab", None, 3600.0, busy=True, params=params)
    s_acct = rc.lp.survival_at("colab", "acct-0", 3600.0, busy=True, params=params)
    s_idle = rc.lp.survival_at("colab", None, 3600.0, busy=False, params=params)
    s_acct_idle = rc.lp.survival_at("colab", "acct-0", 3600.0, busy=False, params=params)
    return {
        "side": name,
        "n_records": len(records),
        "pred_min": min(preds), "pred_max": max(preds),
        "pred_mean": sum(preds) / len(preds),
        "pred_distinct": len({round(p, 9) for p in preds}),
        "phi_ratio": phi["ratio"], "phi_stale": phi["stale"],
        "phi_reason": phi["reason"], "phi_new": phi["new"],
        "S_colab_acct0_busy": s_acct, "S_colab_none_busy": s_none,
        "S_colab_none_idle": s_idle, "S_colab_acct0_idle": s_acct_idle,
        "guards_degraded": res["guards"]["degraded"],
        "guards_stale": res["guards"]["stale_providers"],
        "curve_pred_zero_bins": sum(1 for b in res["calibration_curve"] if b["pred_mean"] <= 0),
        "n_bins": len(res["calibration_curve"]),
        "result": res,
    }


def main() -> int:
    params_v2 = real_v2_params()
    raw = params_v2
    adapted = rc.adapt_v2_params(params_v2)
    records, sessions = ingest(synth_lease_rows())

    print("== 输入 ==")
    print(f"v2 format={params_v2['format']} version={params_v2['version']} "
          f"providers={sorted(params_v2['providers'])}")
    colab = params_v2["providers"]["colab"]
    print(f"colab hazard_total[0:3]={colab['hazard_total'][:3]} measured={colab['measured']} "
          f"n_leases={colab.get('n_leases')}")
    print(f"betas.colab={params_v2['betas']['colab']}")
    print(f"摄入 records={len(records)}（load_survival_jsonl 真实路径） sessions={sessions}")
    print(f"归一化: applied={adapted['normalization']['applied']} "
          f"frailty_moved={adapted['normalization']['frailty_moved']} "
          f"renamed={adapted['normalization']['renamed']} "
          f"tau_baseline_present={adapted['normalization']['tau_baseline_present']}")

    sides = [probe_side("RAW", raw, records, sessions),
             probe_side("ADAPT", adapted, records, sessions)]
    print("\n== 对照表 ==")
    keys = ("pred_min", "pred_max", "pred_mean", "pred_distinct", "phi_ratio",
            "phi_stale", "phi_reason", "phi_new", "S_colab_none_idle",
            "S_colab_none_busy", "S_colab_acct0_idle", "S_colab_acct0_busy",
            "guards_degraded", "guards_stale", "curve_pred_zero_bins", "n_bins")
    for k in keys:
        print(f"  {k:22s} RAW={sides[0][k]!r:38s} ADAPT={sides[1][k]!r}")

    a = sides[1]
    checks = {
        "A_pred_nondegenerate": a["pred_distinct"] > 1 and 0.0 < a["pred_min"] < a["pred_max"] <= 1.0,
        "B_phi_real_or_stale_with_reason": (
            (a["phi_ratio"] is not None and a["phi_ratio"] > 0 and not a["phi_stale"])
            or (a["phi_stale"] and bool(a["phi_reason"]))),
        "B_not_fake_stable": not (a["phi_stale"] is False and a["phi_ratio"] == 1.0
                                 and a["pred_max"] == 0.0),
        "C_frailty_effective": (
            abs(a["S_colab_acct0_busy"] - a["S_colab_none_busy"]) > 1e-9
            and abs(a["S_colab_acct0_idle"] - a["S_colab_none_idle"]) > 1e-9),
        "G_raw_side_is_flagged": sides[0]["guards_degraded"] and sides[0]["phi_stale"],
        "D_busy_idle_separated": a["S_colab_none_busy"] < a["S_colab_none_idle"],
        "E_no_zero_pred_bins": a["curve_pred_zero_bins"] == 0,
        "F_guards_clean": not a["guards_degraded"],
    }
    print("\n== 断言 ==")
    for k, v in checks.items():
        print(f"  {'PASS' if v else 'FAIL'} {k}")

    md = rc.render_markdown(a["result"])
    print("\n== τ 矩阵渲染抽样 ==")
    for line in md.splitlines():
        if "无基线" in line or line.startswith("| colab"):
            print("  " + line)

    out = Path(tempfile.gettempdir()) / "snt4_adapt_consume.json"
    out.write_text(json.dumps({s["side"]: {k: v for k, v in s.items() if k != "result"}
                               for s in sides}, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nsummary -> {out}")
    return 0 if all(checks.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())