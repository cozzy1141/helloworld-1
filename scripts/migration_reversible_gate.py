#!/usr/bin/env python3
"""Migration reversible gate: every migration ships a down, or an explicit
irreversible declaration with reason + verified backup (shadow default).

Registry: {"entries":[{id,owner,up,down?,irreversible?,irreversible_reason?,
                        backup_verified?,checksum}]}
Applied:  {"applied":[{id,checksum}]}  (in application order; may be empty)
Violations: missing_down / irreversible_without_reason /
irreversible_without_backup / empty_up / checksum_drift /
unknown_checksum (null/missing: UNKNOWN, never PASS) /
unregistered_migration / out_of_order (applied order vs registry order) /
duplicate / missing_fields. Registered-but-not-applied = pending, not a
violation. shadow rc0, --enforce rc1 on violations, missing/bad/empty
registry input rc2 UNKNOWN (no fake green).
"""
import argparse, json, sys

def load(path, key, allow_empty=False):
    with open(path) as f:
        data = json.load(f)
    items = data.get(key)
    if not isinstance(items, list) or (not items and not allow_empty):
        raise ValueError(f"{key} missing/empty")
    return items

def text(v):
    return isinstance(v, str) and bool(v.strip())

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--applied", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries")
        applied = load(a.applied, "applied", allow_empty=True)
    except Exception as e:
        print(json.dumps({"verdict": "UNKNOWN", "error": str(e), "violations": []}))
        return 2
    viol = []
    def add(kind, mid, detail=""):
        viol.append({"kind": kind, "id": mid, "detail": detail})
    reg, order = {}, {}
    for i, e in enumerate(entries):
        mid = e.get("id") if isinstance(e, dict) else None
        if mid and mid in reg:
            add("duplicate", mid)
        if not isinstance(e, dict) or not text(e.get("id")) or not text(e.get("owner")) \
                or not text(e.get("checksum")) or "up" not in e:
            add("missing_fields", mid or "?", "id/owner/up/checksum required")
            continue
        if mid in reg:
            continue
        reg[mid] = e
        order[mid] = i
        if not text(e.get("up")):
            add("empty_up", mid)
        if e.get("irreversible"):
            if not text(e.get("irreversible_reason")):
                add("irreversible_without_reason", mid)
            if e.get("backup_verified") is not True:
                add("irreversible_without_backup", mid, "backup_verified must be true")
        elif not text(e.get("down")):
            add("missing_down", mid, "down required unless irreversible declared")
    seen, last = set(), -1
    for r in applied:
        if not isinstance(r, dict) or not text(r.get("id")):
            add("missing_fields", "?", "applied id required")
            continue
        mid = r["id"]
        if mid in seen:
            add("duplicate", mid, "applied")
            continue
        seen.add(mid)
        if mid not in reg:
            add("unregistered_migration", mid)
            continue
        if order[mid] < last:
            add("out_of_order", mid, "applied order diverges from registry order")
        last = max(last, order[mid])
        if not text(r.get("checksum")):
            add("unknown_checksum", mid, "checksum null/missing: UNKNOWN not PASS")
        elif r["checksum"] != reg[mid]["checksum"]:
            add("checksum_drift", mid, "applied checksum != registry checksum (edited after apply?)")
    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "mode": "enforce" if a.enforce else "shadow",
           "registered": len(reg), "applied": len(seen), "pending": len(reg) - len(seen & set(reg)),
           "violations": viol}
    print(json.dumps(out) if a.json else f"{verdict} registered={len(reg)} applied={len(seen)} violations={len(viol)}")
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
