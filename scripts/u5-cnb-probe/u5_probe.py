#!/usr/bin/env python3
"""U5 probe: CNB core-hour delta + PLAN section-9 evidence verdicts.
Local evidence only. Missing data -> None/UNKNOWN, never 0. No config writes."""
import json, math, statistics, sys
from pathlib import Path

def cnb_core_hours(samples_min, cpus, used, quota):
    if not samples_min or cpus is None:
        return {"median_min": None, "core_h_per_build": None,
                "remaining_core_h": None, "builds_remaining": None,
                "cpus2_core_h_per_build": None, "cpus2_saving_pct": None,
                "cpus2_wall_min": None}
    med = statistics.median(samples_min)
    per = med / 60 * cpus
    rem = None if (used is None or quota is None) else round(quota - used, 10)
    return {"median_min": med, "core_h_per_build": per,
            "remaining_core_h": rem,
            "builds_remaining": None if rem is None else math.floor(rem / per),
            "cpus2_core_h_per_build": med / 60 * 2,
            "cpus2_saving_pct": (1 - 2 / cpus) * 100 if cpus else None,
            "cpus2_wall_min": None}  # wall-clock at 2 cpus unmeasured: UNKNOWN

def parse_plan_section9(text):
    items, in_s9 = [], False
    for line in text.splitlines():
        if line.startswith("## 9."): in_s9 = True; continue
        if in_s9 and line.startswith("## "): break
        if in_s9 and line.startswith("[]"): items.append(line[2:].strip())
    return items

def verdict(evidence_age_days, live_rows):
    if live_rows and evidence_age_days is not None and evidence_age_days <= 1:
        return "PASS_CANDIDATE"
    return "UNKNOWN_NEEDS_LIVE"

def main():
    plan = Path.home() / "workspace/your_files/PLAN.md"
    if not plan.exists():
        print(json.dumps({"error": "PLAN.md missing"})); return 2
    items = parse_plan_section9(plan.read_text(encoding="utf-8"))
    # Local documented evidence (see checkpoint.md for sources/dates)
    cnb = cnb_core_hours([6, 8, 8, 7, 7, 9], cpus=8, used=144.78, quota=160)
    out = {
        "plan_section9_items": items,
        "cnb": {**cnb, "evidence": "quota 144.78/160 @2026-12-24 22:15 (train-85); "
                "samples PR75-81 6-9min (cnb-build-opt-01); cpus=8 (cnb-fix patch note)",
                "quota_stale_h": "~5h at 2026-12-25 03:03, recheck before dispatch decision"},
        "section9_verdicts": [
            {"item": i, "verdict": verdict(8, 0),
             "next": "live row required (SSH/dispatch forbidden this slice): "
                     "kaggle autostart restart drill / WS404 4h zero count"}
            for i in items],
    }
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0

if __name__ == "__main__":
    sys.exit(main())
