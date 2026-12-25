#!/usr/bin/env python3
"""Benchmark / performance regression gate (shadow default).

Registry: {"entries":[{name,owner,baseline,tolerance_pct?=10,budget?,
                        direction?="lower_better"|"higher_better",
                        stale_pct?=20,min_samples?=3,max_cv_pct?=10}]}
Results:  {"results":[{name,value,samples?,cv_pct?}]}
Violations: regression (worse than baseline beyond tolerance_pct) /
over_budget (absolute cap, lower_better: value>budget,
higher_better: value<budget) / stale_baseline (better than baseline
beyond stale_pct: ratchet the baseline, never leave it loose) /
unknown_value (null/missing/non-numeric/<=0: UNKNOWN, never PASS) /
unregistered_benchmark / missing_result (registered bench not run:
no-regression unproven) / insufficient_samples / noisy_result
(cv_pct above max_cv_pct) / duplicate / missing_fields.
shadow rc0, --enforce rc1 on violations, missing/bad/empty input
rc2 UNKNOWN (no fake green).
"""
import argparse, json, sys

def load(path, key):
    with open(path) as f:
        data = json.load(f)
    items = data.get(key)
    if not isinstance(items, list) or not items:
        raise ValueError(f"{key} missing/empty")
    return items

def text(v):
    return isinstance(v, str) and bool(v.strip())

def num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--results", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries")
        results = load(a.results, "results")
    except Exception as e:
        print(json.dumps({"verdict": "UNKNOWN", "error": str(e), "violations": []}))
        return 2
    viol = []
    def add(kind, name, detail=""):
        viol.append({"kind": kind, "name": name, "detail": detail})
    reg = {}
    for e in entries:
        name = e.get("name") if isinstance(e, dict) else None
        if name and name in reg:
            add("duplicate", name)
            continue
        if not isinstance(e, dict) or not text(e.get("name")) \
                or not text(e.get("owner")) or not num(e.get("baseline")):
            add("missing_fields", name or "?", "name/owner/baseline>0 required")
            continue
        if e.get("direction", "lower_better") not in ("lower_better", "higher_better"):
            add("missing_fields", name, "direction must be lower_better|higher_better")
            continue
        reg[name] = e
    seen = set()
    for r in results:
        if not isinstance(r, dict) or not text(r.get("name")):
            add("missing_fields", "?", "result name required")
            continue
        name = r["name"]
        if name in seen:
            add("duplicate", name, "results")
            continue
        seen.add(name)
        if name not in reg:
            add("unregistered_benchmark", name)
            continue
        e = reg[name]
        if not num(r.get("value")):
            add("unknown_value", name, "value null/missing/<=0: UNKNOWN not PASS")
            continue
        v, base = float(r["value"]), float(e["baseline"])
        tol = float(e.get("tolerance_pct", 10)) / 100.0
        stale = float(e.get("stale_pct", 20)) / 100.0
        higher = e.get("direction", "lower_better") == "higher_better"
        delta_pct = round((v - base) / base * 100, 2)
        if (v < base * (1 - tol)) if higher else (v > base * (1 + tol)):
            add("regression", name, f"value={v} baseline={base} delta_pct={delta_pct}")
        elif (v > base * (1 + stale)) if higher else (v < base * (1 - stale)):
            add("stale_baseline", name,
                f"value={v} baseline={base} delta_pct={delta_pct}: ratchet baseline")
        if num(e.get("budget")):
            b = float(e["budget"])
            if (v < b) if higher else (v > b):
                add("over_budget", name, f"value={v} budget={b}")
        if "samples" in r:
            if not num(r.get("samples")) or r["samples"] < e.get("min_samples", 3):
                add("insufficient_samples", name,
                    f"samples={r.get('samples')} min={e.get('min_samples', 3)}")
        if num(r.get("cv_pct")) and r["cv_pct"] > e.get("max_cv_pct", 10):
            add("noisy_result", name,
                f"cv_pct={r['cv_pct']} max={e.get('max_cv_pct', 10)}")
    for name in reg:
        if name not in seen:
            add("missing_result", name, "registered benchmark not run")
    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "mode": "enforce" if a.enforce else "shadow",
           "registered": len(reg), "results": len(seen), "violations": viol}
    print(json.dumps(out) if a.json else
          f"{verdict} registered={len(reg)} results={len(seen)} violations={len(viol)}")
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
