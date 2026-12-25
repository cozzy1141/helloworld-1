#!/usr/bin/env python3
"""Trunk canary probe judge (local, offline; feed real rows after deploy).

Input JSON (stdin or --file):
{"deployed_sha":"sha-x","expected_sha":"sha-x","healthy":true,
 "true_rows":3,"frames":10,"agents":1,"fatal":0}
Verdict: PASS exit0 / FAIL exit1 / UNKNOWN exit3.
healthy alone never PASS; agents=0 / missing denominator -> UNKNOWN
(never 0%); sha mismatch or fatal>0 -> FAIL.
"""
import argparse, json, sys

def judge(d):
    if not isinstance(d, dict):
        return "UNKNOWN", ["input_not_object"]
    missing = [k for k in ("deployed_sha","expected_sha","healthy",
                           "true_rows","frames","agents","fatal")
               if d.get(k) is None]
    if missing:
        return "UNKNOWN", [f"missing:{k}" for k in missing]
    for k in ("true_rows", "frames", "agents", "fatal"):
        if isinstance(d[k], bool) or not isinstance(d[k], (int, float)):
            return "UNKNOWN", [f"bad_type:{k}"]
    if d["agents"] < 0:
        return "UNKNOWN", ["agents_negative_bad_denominator"]
    if d["agents"] == 0:
        # No executor denominator: a PASS/0% here would be fake true-row.
        return "UNKNOWN", ["agents_0_no_denominator"]
    fails = []
    if d["deployed_sha"] != d["expected_sha"]:
        fails.append("sha_mismatch")
    if d["healthy"] is not True:
        fails.append("not_healthy")
    if not isinstance(d["fatal"], (int, float)) or d["fatal"] > 0:
        fails.append("fatal_present")
    if fails:
        return "FAIL", fails
    if d["true_rows"] <= 0 or d["frames"] <= 0:
        return "UNKNOWN", ["no_true_rows_yet_pending"]
    return "PASS", [f"true_rows={d['true_rows']}", f"frames={d['frames']}"]

CASES = [
    ({"deployed_sha":"s","expected_sha":"s","healthy":True,"true_rows":3,"frames":10,"agents":1,"fatal":0}, "PASS"),
    ({"deployed_sha":"s","expected_sha":"s","healthy":True,"true_rows":0,"frames":0,"agents":1,"fatal":0}, "UNKNOWN"),
    ({"deployed_sha":"s","expected_sha":"s","healthy":True,"true_rows":3,"frames":10,"agents":0,"fatal":0}, "UNKNOWN"),
    ({"deployed_sha":"a","expected_sha":"s","healthy":True,"true_rows":3,"frames":10,"agents":1,"fatal":0}, "FAIL"),
    ({"deployed_sha":"s","expected_sha":"s","healthy":True,"true_rows":3,"frames":10,"agents":1,"fatal":1}, "FAIL"),
    ({"deployed_sha":"s","expected_sha":"s","healthy":True}, "UNKNOWN"),
]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file"); ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        for i, (inp, want) in enumerate(CASES):
            got, why = judge(inp)
            assert got == want, f"case{i} got={got} want={want} {why}"
        print(f"trunk-canary-probe selftest {len(CASES)}/{len(CASES)} PASS")
        return 0
    raw = open(a.file).read() if a.file else sys.stdin.read()
    try:
        d = json.loads(raw) if raw.strip() else None
    except Exception as e:
        print(json.dumps({"verdict":"UNKNOWN","reasons":[f"bad_json:{e}"]})); return 3
    v, why = judge(d)
    print(json.dumps({"verdict": v, "reasons": why}))
    return {"PASS":0,"FAIL":1,"UNKNOWN":3}[v]

if __name__ == "__main__":
    sys.exit(main())
