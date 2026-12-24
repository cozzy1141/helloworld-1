#!/usr/bin/env python3
"""Folder circuit-breaker judge (PLAN §0:9).

Input: per-folder recent-window counts. Verdicts:
  closed      dispatchable (healthy, enough samples)
  open        breaker tripped (failure rate >= threshold, enough samples),
              or canary proof failed
  half_open   tripped but canary in progress (some success, < required)
  recoverable canary double-proof complete -> recommend closing breaker
  UNKNOWN     insufficient samples / missing fields (never judged closed)
rc: all closed/recoverable=0, any open/half_open=1, any UNKNOWN=3 (open wins).
"""
import json, sys

def judge(rows, fail_rate=0.5, min_samples=4, canary_required=2):
    out = []
    for r in rows:
        folder = r.get("folder")
        keys = ("success", "noext", "cancelled", "canary_success", "canary_total")
        if folder is None or any(k not in r for k in keys):
            out.append({"folder": folder, "verdict": "UNKNOWN", "reason": "missing fields"})
            continue
        success, noext, cancelled = r["success"], r["noext"], r["cancelled"]
        cs, ct = r["canary_success"], r["canary_total"]
        total = success + noext + cancelled
        fails = noext + cancelled
        if ct > 0:
            if cs >= canary_required and ct == cs:
                out.append({"folder": folder, "verdict": "recoverable",
                            "reason": f"canary {cs}/{ct} double-proof, recommend close breaker"})
            elif ct > cs:
                out.append({"folder": folder, "verdict": "open",
                            "reason": f"canary {cs}/{ct} failed, breaker stays open"})
            else:
                out.append({"folder": folder, "verdict": "half_open",
                            "reason": f"canary {cs}/{ct} in progress, need {canary_required} successes"})
            continue
        if total < min_samples:
            out.append({"folder": folder, "verdict": "UNKNOWN",
                        "reason": f"samples {total} < {min_samples}, not judged closed"})
        elif fails / total >= fail_rate:
            out.append({"folder": folder, "verdict": "open",
                        "reason": f"failure rate {fails}/{total} >= {fail_rate}"})
        else:
            out.append({"folder": folder, "verdict": "closed",
                        "reason": f"failure rate {fails}/{total} < {fail_rate}"})
    return out

def main_rc(results):
    verdicts = {r["verdict"] for r in results}
    if verdicts & {"open", "half_open"}:
        return 1
    if "UNKNOWN" in verdicts:
        return 3
    return 0

if __name__ == "__main__":
    rows = json.load(sys.stdin)
    results = judge(rows)
    print(json.dumps(results, ensure_ascii=False))
    sys.exit(main_rc(results))
