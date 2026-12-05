#!/usr/bin/env python3
"""SEED/v1 向后兼容 golden 回归探针。

把「改造前」在固定 SEED 记录上采集的 golden dump（`golden_baseline.json`，随报告提交）
与本分支当前代码的输出逐叶子比对：

- **禁止任何值变化**（相同的叶子必须逐值相等，含浮点）；
- 允许的差异**只有新增键**（`stale`/`reason`/`baseline_present`/`diff_reason`/`guards`/
  `params_normalization`/`shadow_only*` 等）与清单 2 明确要求的
  `params_v3.frailty[p][a]: 标量 → {frailty,measured,shadow_only}`。

用法：
  `env PYTHONPATH=harness python3 reports/probes/golden_backward_compat.py`
退出码 0 = 兼容（无值变化），1 = 出现值变化（回归）。
`--write` 可重建 baseline（仅在有意改变契约时使用）。
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import lease_params as lp  # noqa: E402
import recalibrate as rc  # noqa: E402

BASELINE = Path(__file__).resolve().parent / "golden_baseline.json"

RECS = [
    {"provider": "colab", "account": None, "duration_s": 600.0, "busy": False, "died": True},
    {"provider": "colab", "account": "cozzy1147", "duration_s": 3000.0, "busy": False, "died": True},
    {"provider": "colab", "account": "primary", "duration_s": 1800.0, "busy": True, "died": False},
    {"provider": "kaggle", "account": None, "duration_s": 120.0, "busy": True, "died": True},
]
SESSIONS = {
    "total_sessions": 200, "window_days": 1, "long_sessions": 40, "long_survived": 33,
    "effective_duration_quantiles_min": {"0.5": 18.0, "0.9": 44.0},
}
#: 清单 2 明确要求的位置变更：params_v3.frailty[p][a] 标量 → 容器（唯一允许的形状变更）。
ALLOWED_SHAPE_PATHS = {"run.params_v3.frailty"}
#: 允许"只增长不改值"的推导链（新增解释步骤，不构成值变化）。
ALLOWED_GROWTH_SUFFIX = "derivation_chain"


def _norm(path: str) -> str:
    return path.lstrip(".")


def dump() -> dict:
    return {
        "surv_colab_none_3600": lp.survival_at("colab", None, 3600.0, busy=False, params=lp.SEED),
        "surv_colab_acct_3600": lp.survival_at("colab", "cozzy1147", 3600.0, busy=False, params=lp.SEED),
        "surv_colab_busy_3600": lp.survival_at("colab", None, 3600.0, busy=True, params=lp.SEED),
        "preds": [rc.predicted_interruption(r, lp.SEED) for r in RECS],
        "phi": rc.recalibrate_phi(rc.calibration_curve(RECS, lp.SEED)),
        "rul": rc.recalibrate_rul_guard({"long_sessions": 40, "long_survived": 33}),
        "takeover": rc.recalibrate_takeover(RECS, lp.SEED),
        "nv": rc.newsvendor_target(SESSIONS),
        "tau": rc.tau_matrix(RECS, lp.SEED),
        "run": rc.run_recalibration(lp.SEED, RECS, SESSIONS),
    }


def diff(before, after, path: str, out: dict[str, str]) -> None:
    if isinstance(before, dict) and isinstance(after, dict):
        for key in sorted(set(before) | set(after)):
            sub = f"{path}.{key}"
            if key not in before:
                out.setdefault("ADDED", []).append(sub)
            elif key not in after:
                out.setdefault("REMOVED", []).append(sub)
            else:
                diff(before[key], after[key], sub, out)
    elif isinstance(before, list) and isinstance(after, list):
        if len(before) != len(after):
            sub = _norm(path)
            grown = sub.endswith(ALLOWED_GROWTH_SUFFIX) and len(after) > len(before)
            out.setdefault("CHAIN_GROWN" if grown else "LEN", []).append(
                f"{sub}: {len(before)} -> {len(after)}")
        for idx, (b, a) in enumerate(zip(before, after)):
            diff(b, a, f"{path}[{idx}]", out)
    elif before != after:
        sub = _norm(path)
        allowed = any(sub == p or sub.startswith(p + ".") for p in ALLOWED_SHAPE_PATHS)
        bucket = "SHAPE_ALLOWED" if allowed else "CHANGED"
        out.setdefault(bucket, []).append(f"{sub}: {before!r} -> {after!r}")


def main(argv: list[str]) -> int:
    after = json.loads(json.dumps(dump(), ensure_ascii=False, default=str))
    if "--write" in argv:
        BASELINE.write_text(json.dumps(after, ensure_ascii=False, indent=1, sort_keys=True),
                            encoding="utf-8")
        print(f"baseline written: {BASELINE}")
        return 0
    before = json.loads(BASELINE.read_text(encoding="utf-8"))
    out: dict[str, list[str]] = {}
    diff(before, after, "", out)
    for bucket in ("CHANGED", "REMOVED", "LEN", "SHAPE_ALLOWED", "CHAIN_GROWN", "ADDED"):
        rows = out.get(bucket) or []
        print(f"{bucket}: {len(rows)}")
        if bucket in ("CHANGED", "REMOVED", "LEN", "SHAPE_ALLOWED", "CHAIN_GROWN"):
            for row in rows:
                print("  " + row)
    changed = len(out.get("CHANGED") or []) + len(out.get("REMOVED") or []) + len(out.get("LEN") or [])
    print("\n向后兼容:", "PASS（无值变化）" if changed == 0 else "FAIL（出现值变化）")
    print("新增键（预期：stale/reason/baseline_present/diff_reason/guards/shadow_only*）:",
          len(out.get("ADDED") or []))
    return 0 if changed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))