#!/usr/bin/env python3
"""Timeout / deadline-propagation gate (shadow default).

Registry: {"entries":[{name,owner,timeout_ms,propagate?,
                       min_remaining_ms?,unlimited_reason?}]}
  timeout_ms>0 is the per-call budget; timeout_ms=0 means unlimited
  and must carry unlimited_reason (0=unlimited is a decision, not a
  default). propagate defaults true: every call must carry a
  deadline_ms inherited from its caller.
Observations: {"calls":[{operation,call_id,parent_id?,started_ms,
                          deadline_ms?,finished_ms?,
                          status:"success"|"error"|"timeout"|
                                 "cancelled"|"unknown"}]}
Violations: unbounded_without_reason (registry timeout_ms=0, no
unlimited_reason) / unregistered_operation / missing_deadline
(propagate required but no deadline_ms: UNKNOWN, never PASS) /
deadline_exceeds_parent (child deadline later than parent's: the
child outlives the caller that would cancel it) /
deadline_exceeds_budget (deadline-started > registered timeout_ms) /
expired_at_start (started at/after deadline: doomed work started
anyway) / insufficient_slack (deadline-started < min_remaining_ms) /
late_success (finished after deadline with status=success: a late
result accepted as good; status=timeout/cancelled is enforcement
working, not a violation) / timeout_not_enforced (ran past budget,
no deadline fired, still success) / negative_duration
(finished<started: clock or record broken) / orphan_parent /
parent_cycle / duplicate_call / unknown_status (UNKNOWN, never
PASS) / ghost_entry / duplicate / missing_fields.
shadow rc0, --enforce rc1 on violations, missing/bad input or empty
observations rc2 UNKNOWN (no fake green).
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

def num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--observations", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries", allow_empty=True)
        calls = load(a.observations, "calls")
    except Exception as e:
        print(json.dumps({"verdict": "UNKNOWN", "error": str(e),
                          "violations": []}))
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
        if not isinstance(e, dict) or not text(name) \
                or not text(e.get("owner")) \
                or not num(e.get("timeout_ms")) or e["timeout_ms"] < 0:
            add("missing_fields", name or "?",
                "name/owner/timeout_ms>=0 required")
            continue
        reg[name] = e
        if e["timeout_ms"] == 0 and not text(e.get("unlimited_reason")):
            add("unbounded_without_reason", name,
                "timeout_ms=0 (unlimited) without unlimited_reason")

    by_id = {}
    seen_ops = set()
    valid = []
    for c in calls:
        if not isinstance(c, dict) or not text(c.get("operation")) \
                or not text(c.get("call_id")) \
                or not num(c.get("started_ms")) or "status" not in c:
            add("missing_fields",
                (c.get("operation") if isinstance(c, dict) else None) or "?",
                "operation/call_id/started_ms/status required")
            continue
        if c["call_id"] in by_id:
            add("duplicate_call", c["call_id"])
            continue
        by_id[c["call_id"]] = c
        seen_ops.add(c["operation"])
        valid.append(c)

    # parent cycles: walk each chain once, flag the entry point
    for c in valid:
        seen, cur = set(), c
        while cur is not None and text(cur.get("parent_id")):
            pid = cur["parent_id"]
            if pid in seen or pid == c["call_id"]:
                add("parent_cycle", c["call_id"], f"via {pid}")
                break
            seen.add(pid)
            cur = by_id.get(pid)

    for c in valid:
        label = f"{c['operation']}/{c['call_id']}"
        e = reg.get(c["operation"])
        if e is None:
            add("unregistered_operation", label)
        if c["status"] not in ("success", "error", "timeout",
                               "cancelled", "unknown"):
            add("unknown_status", label, f"status {c['status']!r}")
        started = c["started_ms"]
        deadline = c.get("deadline_ms")
        finished = c.get("finished_ms")
        if deadline is not None and not num(deadline):
            add("missing_fields", label, "deadline_ms not numeric")
            deadline = None
        if finished is not None and not num(finished):
            add("missing_fields", label, "finished_ms not numeric")
            finished = None
        if finished is not None and finished < started:
            add("negative_duration", label,
                f"finished {finished} < started {started}")
        parent = None
        if text(c.get("parent_id")):
            parent = by_id.get(c["parent_id"])
            if parent is None:
                add("orphan_parent", label,
                    f"parent {c['parent_id']} not observed")
        if e is not None and e.get("propagate", True) \
                and deadline is None:
            add("missing_deadline", label,
                "propagate required but no deadline_ms")
        if deadline is not None:
            if parent is not None and num(parent.get("deadline_ms")) \
                    and deadline > parent["deadline_ms"]:
                add("deadline_exceeds_parent", label,
                    f"{deadline} > parent {parent['deadline_ms']}")
            if e is not None and e["timeout_ms"] > 0 \
                    and deadline - started > e["timeout_ms"]:
                add("deadline_exceeds_budget", label,
                    f"window {deadline - started}ms > "
                    f"timeout {e['timeout_ms']}ms")
            if started >= deadline:
                add("expired_at_start", label,
                    f"started {started} >= deadline {deadline}")
            elif e is not None and num(e.get("min_remaining_ms")) \
                    and deadline - started < e["min_remaining_ms"]:
                add("insufficient_slack", label,
                    f"remaining {deadline - started}ms < "
                    f"min {e['min_remaining_ms']}ms")
            if finished is not None and finished > deadline \
                    and c["status"] == "success":
                add("late_success", label,
                    f"finished {finished} > deadline {deadline}")
        elif e is not None and e["timeout_ms"] > 0 \
                and finished is not None \
                and finished - started > e["timeout_ms"] \
                and c["status"] == "success":
            add("timeout_not_enforced", label,
                f"ran {finished - started}ms > timeout "
                f"{e['timeout_ms']}ms, no deadline, still success")

    for name in reg:
        if name not in seen_ops:
            add("ghost_entry", name, "registered but no calls observed")

    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "violations": viol,
           "registered": len(reg), "calls": len(valid)}
    if a.json:
        print(json.dumps(out))
    else:
        print(verdict, f"registered={len(reg)} calls={len(valid)}")
        for v in viol:
            print(f"  {v['kind']} {v['name']} {v['detail']}")
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
