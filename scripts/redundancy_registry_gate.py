#!/usr/bin/env python3
"""§4.1 冗余判真登记表门: dupbaseline 报重复块后, 每簇须登记判真结论。
shadow 默认只报 rc0; --enforce 违规 rc1; 登记表缺失/空 rc2 UNKNOWN 禁假绿。零依赖 py3。"""
import argparse, datetime, json, sys
from pathlib import Path
VERDICTS = {"true_redundant", "false_positive", "unknown"}
ACTIONS = {"merge", "keep", "delete", "pending"}

def check(reg, today):
    v = []
    entries = reg.get("entries")
    if not isinstance(entries, list):
        return ["entries_not_list"], 0
    seen = set()
    for e in entries:
        eid = e.get("id", "?")
        if eid in seen: v.append(f"{eid}:dup_id")
        seen.add(eid)
        if e.get("verdict") not in VERDICTS: v.append(f"{eid}:bad_verdict")
        if e.get("action") not in ACTIONS: v.append(f"{eid}:bad_action")
        if not str(e.get("evidence", "")).strip(): v.append(f"{eid}:no_evidence")
        if not str(e.get("owner", "")).strip(): v.append(f"{eid}:no_owner")
        if not e.get("paths"): v.append(f"{eid}:no_paths")
        exp = e.get("expires", "")
        try:
            if datetime.date.fromisoformat(exp) < today: v.append(f"{eid}:expired")
        except (ValueError, TypeError):
            v.append(f"{eid}:bad_expires")
        if e.get("verdict") == "true_redundant" and e.get("action") == "keep":
            v.append(f"{eid}:true_redundant_but_keep")
    return v, len(entries)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--today", default=datetime.date.today().isoformat())
    ap.add_argument("--pilot-cluster", default="")
    ap.add_argument("--pilot-min", type=int, default=0)
    a = ap.parse_args()
    p = Path(a.registry)
    out = {"status": "UNKNOWN", "entries": 0, "violations": [], "pilot_count": 0}
    if not p.is_file():
        out["violations"] = ["registry_missing"]
        print(json.dumps(out) if a.json else "UNKNOWN registry_missing"); return 2
    try:
        reg = json.loads(p.read_text())
    except (ValueError, OSError):
        out["violations"] = ["registry_unreadable"]
        print(json.dumps(out) if a.json else "UNKNOWN registry_unreadable"); return 2
    if not reg.get("entries"):
        out["violations"] = ["entries_empty"]
        print(json.dumps(out) if a.json else "UNKNOWN entries_empty"); return 2
    today = datetime.date.fromisoformat(a.today)
    violations, n = check(reg, today)
    pilot = sum(1 for e in reg["entries"] if e.get("cluster") == a.pilot_cluster) if a.pilot_cluster else 0
    if a.pilot_cluster and pilot < a.pilot_min:
        violations.append(f"pilot_cluster_below_min:{pilot}<{a.pilot_min}")
    out.update(status="GREEN" if not violations else "RED", entries=n,
               violations=violations, pilot_count=pilot)
    print(json.dumps(out) if a.json else f"{out['status']} entries={n} violations={violations}")
    return 1 if (violations and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
