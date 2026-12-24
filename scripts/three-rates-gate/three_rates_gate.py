#!/usr/bin/env python3
"""PLAN §0:35 提质提速 S0 三率 + intake 机器门.

输入 session 结算行 + now，输出三率与判定。样本不足率报 null 不报 0%；
UNKNOWN 超 TTL 逐项报警。真结算数据喂入与 intake 接线归主会话。
"""
from __future__ import annotations

import json
import sys


def evaluate(rows, now, *, min_sample=10, min_merge_rate=0.5,
             max_false_done_rate=0.1, unknown_ttl_s=24 * 3600):
    rows = list(rows or [])
    n = len(rows)
    over_ttl = [
        {"session_id": r.get("session_id"),
         "unknown_age_s": now - r["unknown_since_ts"]}
        for r in rows
        if isinstance(r.get("unknown_since_ts"), (int, float))
        and now - r["unknown_since_ts"] > unknown_ttl_s
    ]
    out = {"sample": n, "merge_rate": None, "true_row_rate": None,
           "false_done_rate": None, "intake_rate": None,
           "unknown_over_ttl": over_ttl}
    if n < min_sample:
        out.update(verdict="UNKNOWN", rc=3,
                   reason=f"sample {n} < {min_sample}; rates null not 0%")
        return out
    merged = sum(1 for r in rows if r.get("merged"))
    true_rows = sum(1 for r in rows if r.get("merged") and r.get("true_row"))
    false_done = sum(1 for r in rows if r.get("claimed_done") and not r.get("merged"))
    intake_ok = sum(1 for r in rows if r.get("intake_fields"))
    out["merge_rate"] = merged / n
    out["true_row_rate"] = (true_rows / merged) if merged else None
    out["false_done_rate"] = false_done / n
    out["intake_rate"] = intake_ok / n
    if out["merge_rate"] < min_merge_rate or out["false_done_rate"] > max_false_done_rate:
        out.update(verdict="FAIL", rc=1,
                   reason=f"merge_rate={out['merge_rate']:.3f} false_done_rate={out['false_done_rate']:.3f}")
    elif over_ttl:
        out.update(verdict="ALERT", rc=2,
                   reason=f"{len(over_ttl)} UNKNOWN over TTL {unknown_ttl_s}s")
    else:
        out.update(verdict="PASS", rc=0, reason="three rates within thresholds")
    return out


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    data = json.load(sys.stdin)
    if isinstance(data, dict):
        rows, now = data.get("rows", []), data.get("now")
    else:
        rows, now = data, None
    if now is None:
        print(json.dumps({"verdict": "UNKNOWN", "rc": 3, "reason": "now required"}))
        return 3
    out = evaluate(rows, now)
    print(json.dumps(out, ensure_ascii=False))
    return out["rc"]


if __name__ == "__main__":
    raise SystemExit(main())
