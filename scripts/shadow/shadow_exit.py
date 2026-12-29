#!/usr/bin/env python3
"""Shadow-layer exit registry: every shadow surface carries an exit
condition + deadline, or it is a violation. CLI caller: --check."""
import json, sys

SURFACES = [
    {"name": "caller", "paths": ["internal/router/shadow_caller.go"],
     "exit_condition": "shadow caller samples>=20 false-block=0 then enforce or delete",
     "deadline": "2027-01-05"},
    {"name": "instabox", "paths": ["cmd/bridge/sched_ibx_shadow.go", "internal/sched/ibxshadow.go"],
     "exit_condition": "instabox canary true row PASS then cutover, shadow sched deleted",
     "deadline": "2027-01-05"},
    {"name": "trunk", "paths": ["cmd/bridge/tasks_shadow.go"],
     "exit_condition": "trunk-gate dry_run true row PASS then tasks_shadow deleted",
     "deadline": "2027-01-05"},
    {"name": "laneqshadow", "paths": ["internal/laneqshadow/runner.go", "deploy/laneq-shadow/README.md"],
     "exit_condition": "laneq shadow samples>=20 reconcile ok then strangle or delete",
     "deadline": "2027-01-05"},
]
KNOWN = {s["name"] for s in SURFACES}

def violations(surfaces):
    out = []
    for s in surfaces:
        if s["name"] not in KNOWN:
            out.append(f"unknown surface {s['name']}")
        if not s.get("exit_condition"):
            out.append(f"{s['name']}: missing exit_condition")
        if not s.get("deadline"):
            out.append(f"{s['name']}: missing deadline")
        if not s.get("paths"):
            out.append(f"{s['name']}: missing paths")
    return out

if __name__ == "__main__":
    v = violations(SURFACES)
    print(json.dumps({"ok": not v, "surfaces": [s["name"] for s in SURFACES], "violations": v}))
    sys.exit(0 if not v else 1)
