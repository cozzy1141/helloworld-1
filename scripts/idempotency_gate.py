#!/usr/bin/env python3
"""Idempotency / retry-policy gate (shadow default).

Registry: {"entries":[{name,owner,idempotency:"key"|"natural"|"none",
                       max_attempts,non_retryable_errors?[],
                       min_backoff_ms?}]}  (empty list is valid)
Observations: {"attempts":[{operation,logical_id,attempt,
                             idempotency_key?,status:"success"|"error"|
                             "unknown",error_class?,effect_id?,ts_ms?}]}
Attempts are grouped by (operation, logical_id); one logical_id is one
logical operation however many times it was attempted.
Violations: retry_without_idempotency (registry: max_attempts>1 but
idempotency=none: a retry policy without a dedup story) /
unregistered_operation / non_idempotent_retried (observed >1 attempt
on a none operation) / missing_idempotency_key (idempotency=key but an
attempt carries no key) / key_changed_across_retries (same logical_id,
different keys: dedup defeated) / key_reuse_across_logical (same key,
different logical_id: second caller silently gets first's effect) /
duplicate_effect (>1 distinct effect_id among successes of one
logical_id: exactly-once breached) / retry_after_success /
retry_budget_exceeded (attempts > max_attempts) /
retry_on_non_retryable (retried after a declared non-retryable
error_class) / unknown_outcome_without_key (status=unknown then retry
with idempotency=none: the first attempt may have landed) /
backoff_too_short (consecutive ts_ms closer than min_backoff_ms) /
attempt_sequence_gap / duplicate_attempt / unknown_status (UNKNOWN,
never PASS) / ghost_entry / duplicate / missing_fields.
shadow rc0, --enforce rc1 on violations, missing/bad input or empty
observations rc2 UNKNOWN (no fake green).
"""
import argparse, json, sys
from collections import defaultdict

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
    ap.add_argument("--observations", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries", allow_empty=True)
        attempts = load(a.observations, "attempts")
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
                or e.get("idempotency") not in ("key", "natural", "none") \
                or not isinstance(e.get("max_attempts"), int) \
                or e["max_attempts"] < 1:
            add("missing_fields", name or "?",
                "name/owner/idempotency/max_attempts>=1 required")
            continue
        reg[name] = e
        if e["max_attempts"] > 1 and e["idempotency"] == "none":
            add("retry_without_idempotency", name,
                f"max_attempts {e['max_attempts']} with idempotency=none")

    groups = defaultdict(list)
    seen_ops = set()
    for x in attempts:
        if not isinstance(x, dict) or not text(x.get("operation")) \
                or not text(x.get("logical_id")) \
                or not isinstance(x.get("attempt"), int) \
                or x["attempt"] < 1 or "status" not in x:
            add("missing_fields",
                (x.get("operation") if isinstance(x, dict) else None) or "?",
                "operation/logical_id/attempt>=1/status required")
            continue
        seen_ops.add(x["operation"])
        groups[(x["operation"], x["logical_id"])].append(x)

    key_owner = {}
    for (op, logical), xs in sorted(groups.items()):
        label = f"{op}/{logical}"
        e = reg.get(op)
        if e is None:
            add("unregistered_operation", label)
        xs.sort(key=lambda x: x["attempt"])
        nums = [x["attempt"] for x in xs]
        if len(set(nums)) != len(nums):
            add("duplicate_attempt", label, f"attempts {nums}")
        elif nums != list(range(1, len(nums) + 1)):
            add("attempt_sequence_gap", label, f"attempts {nums}")
        for x in xs:
            if x["status"] not in ("success", "error", "unknown"):
                add("unknown_status", label, f"status {x['status']!r}")
        keys = [x.get("idempotency_key") for x in xs]
        if e is not None:
            if len(xs) > e["max_attempts"]:
                add("retry_budget_exceeded", label,
                    f"{len(xs)} attempts > {e['max_attempts']}")
            if e["idempotency"] == "none" and len(xs) > 1:
                add("non_idempotent_retried", label,
                    f"{len(xs)} attempts on idempotency=none")
            if e["idempotency"] == "key" and not all(text(k) for k in keys):
                add("missing_idempotency_key", label)
            non_retryable = set(e.get("non_retryable_errors") or [])
            min_backoff = e.get("min_backoff_ms")
            for prev, cur in zip(xs, xs[1:]):
                if prev["status"] == "success":
                    add("retry_after_success", label,
                        f"attempt {cur['attempt']} after success")
                if prev["status"] == "error" \
                        and prev.get("error_class") in non_retryable:
                    add("retry_on_non_retryable", label,
                        f"error_class {prev['error_class']}")
                if prev["status"] == "unknown" \
                        and e["idempotency"] == "none":
                    add("unknown_outcome_without_key", label,
                        "unknown outcome retried with idempotency=none")
                if isinstance(min_backoff, (int, float)) \
                        and isinstance(prev.get("ts_ms"), (int, float)) \
                        and isinstance(cur.get("ts_ms"), (int, float)) \
                        and cur["ts_ms"] - prev["ts_ms"] < min_backoff:
                    add("backoff_too_short", label,
                        f"{cur['ts_ms'] - prev['ts_ms']}ms < {min_backoff}ms")
        present = {k for k in keys if text(k)}
        if len(present) > 1:
            add("key_changed_across_retries", label,
                f"keys {sorted(present)}")
        for k in present:
            owner = key_owner.setdefault((op, k), logical)
            if owner != logical:
                add("key_reuse_across_logical", label,
                    f"key {k} also used by {op}/{owner}")
        effects = {x["effect_id"] for x in xs
                   if x["status"] == "success" and text(x.get("effect_id"))}
        if len(effects) > 1:
            add("duplicate_effect", label, f"effects {sorted(effects)}")

    for name in reg:
        if name not in seen_ops:
            add("ghost_entry", name, "registered but no attempts observed")

    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "violations": viol,
           "registered": len(reg), "logical_operations": len(groups)}
    if a.json:
        print(json.dumps(out))
    else:
        print(verdict, f"registered={len(reg)} "
                       f"logical_operations={len(groups)}")
        for v in viol:
            print(f"  {v['kind']} {v['name']} {v['detail']}")
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
