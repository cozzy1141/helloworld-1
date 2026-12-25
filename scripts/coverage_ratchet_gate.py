#!/usr/bin/env python3
"""Coverage ratchet gate: baseline only rises, never falls (shadow default).

Registry: {"entries":[{package,owner,baseline_pct,floor_pct?}]}
Reports:  {"reports":[{package,coverage_pct}]}
Violations: coverage_regression / below_floor / stale_baseline (coverage far
above baseline -> baseline must be raised) / unregistered_package /
ghost_entry / duplicate / missing_fields / unknown_coverage (null or
non-numeric coverage is UNKNOWN, never PASS).
shadow rc0, --enforce rc1 on violations, missing/bad input rc2 UNKNOWN.
"""
import argparse, json, sys

def load(path, key):
    with open(path) as f:
        data = json.load(f)
    items = data.get(key)
    if not isinstance(items, list) or not items:
        raise ValueError(f"{key} missing/empty")
    return items

def num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--reports", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--tolerance-pct", type=float, default=0.0)
    ap.add_argument("--raise-threshold-pct", type=float, default=5.0)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries")
        reports = load(a.reports, "reports")
    except Exception as e:
        print(json.dumps({"verdict": "UNKNOWN", "error": str(e), "violations": []}))
        return 2
    viol = []
    def add(kind, pkg, detail=""):
        viol.append({"kind": kind, "package": pkg, "detail": detail})
    reg = {}
    for e in entries:
        if isinstance(e, dict) and e.get("package") in reg:
            add("duplicate", e["package"])
        if not isinstance(e, dict) or not e.get("package") or not e.get("owner") or not num(e.get("baseline_pct")):
            add("missing_fields", (e or {}).get("package", "?"), "package/owner/baseline_pct required")
            continue
        if e["package"] in reg:
            continue
        reg[e["package"]] = e
    seen = set()
    for r in reports:
        if not isinstance(r, dict) or not r.get("package"):
            add("missing_fields", "?", "report package required")
            continue
        pkg = r["package"]
        if pkg in seen:
            add("duplicate", pkg, "report")
            continue
        seen.add(pkg)
        if pkg not in reg:
            add("unregistered_package", pkg)
            continue
        cov = r.get("coverage_pct")
        if not num(cov):
            add("unknown_coverage", pkg, "coverage null/non-numeric: UNKNOWN not PASS")
            continue
        base = reg[pkg]["baseline_pct"]
        if cov < base - a.tolerance_pct:
            add("coverage_regression", pkg, f"{cov} < baseline {base}")
        floor = reg[pkg].get("floor_pct")
        if num(floor) and cov < floor:
            add("below_floor", pkg, f"{cov} < floor {floor}")
        if cov > base + a.raise_threshold_pct:
            add("stale_baseline", pkg, f"{cov} >> baseline {base}: raise baseline")
    for pkg in reg:
        if pkg not in seen:
            add("ghost_entry", pkg, "registered but no coverage report")
    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "mode": "enforce" if a.enforce else "shadow",
           "packages": len(reg), "reports": len(seen), "violations": viol}
    print(json.dumps(out, ensure_ascii=False) if a.json else
          f"{verdict} packages={len(reg)} violations={len(viol)}")
    return 1 if (a.enforce and viol) else 0

if __name__ == "__main__":
    sys.exit(main())
