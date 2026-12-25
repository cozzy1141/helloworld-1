#!/usr/bin/env python3
"""Trunk combination gate judge (local, offline).

Input JSON (stdin or --file):
{
  "beta_head": "abc", "main_head": "def",
  "ff_possible": true,
  "packages": [{"name":"p1","sha256":"...","tests_pass":true,
                "smoke_pass":true,"conflicts":false}]
}
Verdict: PASS exit0 / FAIL exit1 / UNKNOWN exit3.
Missing/unknown fields -> UNKNOWN, never filled with 0/false.
Beta deletion 12 gates are out of scope: this gate only decides
whether a green combination may FF main (landing != deploy != enable).
"""
import argparse, json, sys

def judge(d):
    if not isinstance(d, dict):
        return "UNKNOWN", ["input_not_object"]
    reasons = []
    for k in ("beta_head", "main_head", "ff_possible", "packages"):
        if d.get(k) is None:
            reasons.append(f"missing:{k}")
    for k in ("beta_head", "main_head"):
        if k in d and not (isinstance(d[k], str) and d[k].strip()):
            reasons.append(f"empty:{k}")
    if reasons:
        return "UNKNOWN", reasons
    pkgs = d["packages"]
    if not isinstance(pkgs, list) or not pkgs:
        return "UNKNOWN", ["packages_empty_no_denominator"]
    for p in pkgs:
        if not isinstance(p, dict):
            return "UNKNOWN", ["package_not_object"]
        for k in ("name", "sha256", "tests_pass", "smoke_pass", "conflicts"):
            if p.get(k) is None:
                return "UNKNOWN", [f"missing:{p.get('name','?')}.{k}"]
    fails = []
    if d["ff_possible"] is not True:
        fails.append("not_ff_possible")
    for p in pkgs:
        if p["tests_pass"] is not True:
            fails.append(f"tests_not_pass:{p['name']}")
        if p["smoke_pass"] is not True:
            fails.append(f"smoke_not_pass:{p['name']}")
        if p["conflicts"] is not False:
            fails.append(f"conflicts:{p['name']}")
    if fails:
        return "FAIL", fails
    return "PASS", [f"packages={len(pkgs)}", "ff_main_allowed_landing_only"]

CASES = [
    ({"beta_head":"b","main_head":"m","ff_possible":True,
      "packages":[{"name":"p1","sha256":"x","tests_pass":True,"smoke_pass":True,"conflicts":False}]}, "PASS"),
    ({"beta_head":"b","main_head":"m","ff_possible":False,
      "packages":[{"name":"p1","sha256":"x","tests_pass":True,"smoke_pass":True,"conflicts":False}]}, "FAIL"),
    ({"beta_head":"b","main_head":"m","ff_possible":True,
      "packages":[{"name":"p1","sha256":"x","tests_pass":True,"smoke_pass":False,"conflicts":False}]}, "FAIL"),
    ({"beta_head":"b","main_head":"m","ff_possible":True,"packages":[]}, "UNKNOWN"),
    ({"main_head":"m","ff_possible":True,
      "packages":[{"name":"p1","sha256":"x","tests_pass":True,"smoke_pass":True,"conflicts":False}]}, "UNKNOWN"),
    ({"beta_head":"b","main_head":"m","ff_possible":True,
      "packages":[{"name":"p1","tests_pass":True,"smoke_pass":True,"conflicts":False}]}, "UNKNOWN"),
]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file"); ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        for i, (inp, want) in enumerate(CASES):
            got, why = judge(inp)
            assert got == want, f"case{i} got={got} want={want} {why}"
        print(f"trunk-combination-gate selftest {len(CASES)}/{len(CASES)} PASS")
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
