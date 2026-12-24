#!/usr/bin/env python3
"""Verify proposal line numbers match PLAN §0 line-head keywords (read-only).

Proposal rows: | <line> | <keyword> | <action> | ... |
Each row's PLAN line must contain the keyword. Mismatch = error rc1.
Usage: check_proposal.py [proposal.md] [PLAN.md]
"""
import re
import sys
from pathlib import Path

ROW = re.compile(r"^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|")


def check(proposal: Path, plan: Path) -> list[str]:
    plan_lines = plan.read_text(encoding="utf-8").splitlines()
    errors = []
    rows = 0
    for raw in proposal.read_text(encoding="utf-8").splitlines():
        m = ROW.match(raw)
        if not m:
            continue
        rows += 1
        lineno, keyword = int(m.group(1)), m.group(2).strip()
        if lineno < 1 or lineno > len(plan_lines):
            errors.append(f"line {lineno}: out of range (PLAN {len(plan_lines)} lines)")
        elif keyword not in plan_lines[lineno - 1]:
            errors.append(
                f"line {lineno}: keyword {keyword!r} not in PLAN line: "
                f"{plan_lines[lineno - 1][:80]!r}"
            )
    if rows == 0:
        errors.append("no proposal rows parsed")
    return errors


if __name__ == "__main__":
    here = Path(__file__).resolve().parent
    proposal = Path(sys.argv[1]) if len(sys.argv) > 1 else here / "plan-stale-proposal.md"
    plan = Path(sys.argv[2]) if len(sys.argv) > 2 else Path.home() / "workspace/your_files/PLAN.md"
    errs = check(proposal, plan)
    for e in errs:
        print("MISMATCH", e)
    print(f"rows checked, errors={len(errs)}")
    sys.exit(1 if errs else 0)
