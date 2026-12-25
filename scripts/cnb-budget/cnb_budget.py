#!/usr/bin/env python3
"""CNB budget gate: trains affordable from remaining core-hours (estimate).

Input JSON: used_core_hours, limit_core_hours,
per_train_core_hours_estimate, pending_trains.
Verdict: allow / alert (<2 trains left or pending>affordable) /
stop (<1 train) / unknown (missing fields). rc 0/2/1/3.
All train counts are estimates, never measured values.
"""
import json, math, sys

def judge(inp):
    req = ["used_core_hours", "limit_core_hours",
           "per_train_core_hours_estimate", "pending_trains"]
    if not isinstance(inp, dict) or any(inp.get(k) is None for k in req):
        return {"verdict": "unknown", "estimate": True,
                "reason": "missing fields, not filled with 0"}
    used, limit = float(inp["used_core_hours"]), float(inp["limit_core_hours"])
    per = float(inp["per_train_core_hours_estimate"])
    pending = int(inp["pending_trains"])
    if per <= 0 or limit <= 0:
        return {"verdict": "unknown", "estimate": True, "reason": "non-positive limit/per-train"}
    remaining = limit - used
    affordable = max(0, math.floor(remaining / per)) if remaining > 0 else 0
    shortfall = max(0, pending - affordable)
    if affordable < 1:
        verdict = "stop"
    elif affordable < 2 or shortfall > 0:
        verdict = "alert"
    else:
        verdict = "allow"
    return {"verdict": verdict, "estimate": True,
            "remaining_core_hours": round(remaining, 2),
            "affordable_trains_estimate": affordable,
            "pending_trains": pending,
            "shortfall_trains_estimate": shortfall,
            "lease_side_build_recommended": verdict in ("alert", "stop"),
            "note": "per-train cost is an estimate; bind budget decision awaits user"}

def main():
    try:
        inp = json.load(sys.stdin)
    except Exception:
        inp = None
    r = judge(inp)
    print(json.dumps(r, ensure_ascii=False))
    return {"allow": 0, "stop": 1, "alert": 2, "unknown": 3}[r["verdict"]]

if __name__ == "__main__":
    sys.exit(main())
