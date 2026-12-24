#!/usr/bin/env python3
"""Self-check: every triage entry exists in push-queue with matching status,
and any named replacement exists with the claimed status. Read-only."""
import json, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
QUEUE = HERE.parent / "keeper-state" / "push-queue.json"

def main(triage_path):
    queue = {e.get("包名"): e.get("状态") for e in json.load(open(QUEUE))["queue"]}
    triage = json.load(open(triage_path))
    errors = []
    for e in triage["entries"]:
        name, status = e["name"], e["queue_status"]
        if name not in queue:
            errors.append(f"MISSING {name}")
        elif queue[name] != status:
            errors.append(f"STATUS {name}: triage={status} queue={queue[name]}")
        rep = e.get("replacement")
        if rep:
            if rep not in queue:
                errors.append(f"REPLACEMENT-MISSING {name} -> {rep}")
            elif queue[rep] != e.get("replacement_status"):
                errors.append(f"REPLACEMENT-STATUS {name} -> {rep}: triage={e.get('replacement_status')} queue={queue[rep]}")
    held = [n for n, s in queue.items() if s in ("held_red", "held", "held_red_superseded")]
    covered = {e["name"] for e in triage["entries"]}
    for n in held:
        if n not in covered:
            errors.append(f"UNCOVERED {n} ({queue[n]})")
    for err in errors:
        print(err)
    print(f"entries={len(triage['entries'])} held_in_queue={len(held)} errors={len(errors)}")
    return 1 if errors else 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else HERE / "triage.json"))
