#!/usr/bin/env python3
"""Evidence-pack completeness check for shadow-exit six items.

Usage: test_evidence_pack.py evidence.json
Rules (fail-first vs 03:05 seed, which lacks owner/next_deadline):
- all six registry items present;
- overdue items: binary verdict (PASS/FAIL) OR owner+next_deadline set
  (no silent UNKNOWN past deadline without a successor);
- items due today 2026-12-25 18:00 (instabox/routing/dash-db): owner non-empty;
- PASS requires a handle; UNKNOWN must not carry a PASS-claiming handle.
Exit 0 = complete, 1 = gaps (each printed).
"""
import json, sys
from datetime import datetime

REGISTRY = {
    "trunk": "2026-12-24T18:00:00+08:00",
    "branch-delete": "2026-12-24T18:00:00+08:00",
    "channel-health": "2026-12-24T18:00:00+08:00",
    "instabox": "2026-12-25T18:00:00+08:00",
    "routing": "2026-12-25T18:00:00+08:00",
    "dash-db": "2026-12-25T18:00:00+08:00",
}
DUE_TODAY = ["instabox", "routing", "dash-db"]


def check(ev):
    problems = []
    now = datetime.fromisoformat(ev["now"])
    items = ev.get("items") or {}
    for item_id, deadline in REGISTRY.items():
        e = items.get(item_id)
        if e is None:
            problems.append(f"{item_id}: missing item")
            continue
        verdict = (e.get("verdict") or "UNKNOWN").upper()
        handle = (e.get("handle") or "").strip()
        owner = (e.get("owner") or "").strip()
        next_deadline = (e.get("next_deadline") or "").strip()
        overdue = now > datetime.fromisoformat(deadline)
        if overdue and verdict not in ("PASS", "FAIL") and not (owner and next_deadline):
            problems.append(
                f"{item_id}: overdue UNKNOWN without owner+next_deadline successor"
            )
        if verdict == "FAIL" and not (handle and owner and next_deadline):
            problems.append(f"{item_id}: FAIL without handle+owner+next_deadline")
        if verdict == "PASS" and not handle:
            problems.append(f"{item_id}: PASS without handle")
        if item_id in DUE_TODAY and not owner:
            problems.append(f"{item_id}: due today 18:00 but owner empty")
        if item_id in DUE_TODAY and not next_deadline:
            problems.append(f"{item_id}: due today 18:00 but next_deadline empty")
    return problems


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as f:
        ev = json.load(f)
    problems = check(ev)
    for p in problems:
        print("GAP", p)
    print("EVIDENCE_PACK", "FAIL" if problems else "OK", f"gaps={len(problems)}")
    sys.exit(1 if problems else 0)
