#!/usr/bin/env python3
"""Transition kernel invariant checker (PLAN §0:26).

Invariants per train: candidate_sha == merged_sha == deployed_sha (when
deployed); build_digest == canary_digest (when both present);
landing != deploy != enable ordering: flags_enabled requires deployed
and canary_verdict == PASS. Missing digest -> UNKNOWN, never PASS.
rc: PASS=0 FAIL=1 UNKNOWN=3.
"""
import json
import sys


def check_train(t):
    v = []
    unknown = False
    cand, merged, deployed = t.get("candidate_sha"), t.get("merged_sha"), t.get("deployed_sha")
    if not cand or not merged:
        unknown = True
    elif cand != merged:
        v.append(f"candidate_sha {cand} != merged_sha {merged}")
    if deployed and merged and deployed != merged:
        v.append(f"deployed_sha {deployed} != merged_sha {merged}")
    bd, cd = t.get("build_digest"), t.get("canary_digest")
    if deployed or t.get("flags_enabled"):
        if not bd or not cd:
            unknown = True
        elif bd != cd:
            v.append(f"build_digest {bd} != canary_digest {cd}")
    if t.get("flags_enabled"):
        if not deployed:
            v.append("flags_enabled before deploy (enable != deploy ordering)")
        if t.get("canary_verdict") != "PASS":
            v.append(f"flags_enabled without canary PASS (verdict={t.get('canary_verdict')!r})")
    verdict = "FAIL" if v else ("UNKNOWN" if unknown else "PASS")
    return {"train_id": t.get("train_id"), "verdict": verdict, "violations": v}


def check_trains(trains):
    if not trains:
        return {"rc": 3, "verdict": "UNKNOWN", "trains": []}
    results = [check_train(t) for t in trains]
    if any(r["verdict"] == "FAIL" for r in results):
        rc, verdict = 1, "FAIL"
    elif any(r["verdict"] == "UNKNOWN" for r in results):
        rc, verdict = 3, "UNKNOWN"
    else:
        rc, verdict = 0, "PASS"
    return {"rc": rc, "verdict": verdict, "trains": results}


if __name__ == "__main__":
    data = json.load(sys.stdin)
    trains = data["trains"] if isinstance(data, dict) else data
    out = check_trains(trains)
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(out["rc"])
