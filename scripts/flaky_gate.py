#!/usr/bin/env python3
"""Flaky-test quarantine gate (shadow default).

Registry: {"entries":[{name,owner,issue,quarantined_since,expires,
                       max_flip_rate_pct?=20}]}  (empty list is valid)
History:  {"runs":[{name,results:["pass"|"fail"|"skip", ...]}]}
          results oldest-first; skips excluded from flip math.
A test is flaky iff its pass/fail sequence flips at least once.
Violations: unregistered_flaky (flips observed, no quarantine entry:
register it or fix it, never silently retry) / expired_quarantine /
quarantine_too_long (age > --max-quarantine-days, default 30:
quarantine is a loan, not a home) / flip_rate_over (registered but
flipping above its budget) / ghost_entry (registered, no history) /
stable_quarantine (registered, zero flips over >= --min-runs:
unquarantine it) / always_failing (all fail = broken, not flaky;
quarantine must not hide it) / unknown_result (value outside
pass/fail/skip: UNKNOWN, never PASS) / insufficient_history
(registered but < --min-runs samples: cannot judge) / duplicate /
missing_fields (name/owner/issue/dates required).
shadow rc0, --enforce rc1 on violations, missing/bad input or empty
history rc2 UNKNOWN (no fake green).
"""
import argparse, datetime, json, sys

def load(path, key, allow_empty=False):
    with open(path) as f:
        data = json.load(f)
    items = data.get(key)
    if not isinstance(items, list) or (not items and not allow_empty):
        raise ValueError(f"{key} missing/empty")
    return items

def text(v):
    return isinstance(v, str) and bool(v.strip())

def pdate(v):
    return datetime.date.fromisoformat(v) if text(v) else None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--history", required=True)
    ap.add_argument("--today", default=datetime.date.today().isoformat())
    ap.add_argument("--max-quarantine-days", type=int, default=30)
    ap.add_argument("--min-runs", type=int, default=10)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries", allow_empty=True)
        runs = load(a.history, "runs")
        today = datetime.date.fromisoformat(a.today)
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
        try:
            since, expires = pdate(e.get("quarantined_since")), \
                pdate(e.get("expires"))
        except (ValueError, AttributeError):
            since = expires = None
        if not isinstance(e, dict) or not text(name) \
                or not text(e.get("owner")) or not text(e.get("issue")) \
                or since is None or expires is None:
            add("missing_fields", name or "?",
                "name/owner/issue/quarantined_since/expires required")
            continue
        e["_since"], e["_expires"] = since, expires
        reg[name] = e
        if expires < today:
            add("expired_quarantine", name, f"expired {expires}")
        if (today - since).days > a.max_quarantine_days:
            add("quarantine_too_long", name,
                f"{(today - since).days}d > {a.max_quarantine_days}d")

    seen = set()
    for r in runs:
        name = r.get("name") if isinstance(r, dict) else None
        results = r.get("results") if isinstance(r, dict) else None
        if not text(name) or not isinstance(results, list) or not results:
            add("missing_fields", name or "?", "name/results required")
            continue
        if name in seen:
            add("duplicate", name)
            continue
        seen.add(name)
        bad = [x for x in results if x not in ("pass", "fail", "skip")]
        if bad:
            add("unknown_result", name, f"values {sorted(set(map(str, bad)))}")
        seq = [x for x in results if x in ("pass", "fail")]
        if not seq:
            add("unknown_result", name, "no pass/fail samples")
            continue
        flips = sum(1 for x, y in zip(seq, seq[1:]) if x != y)
        flip_pct = 100.0 * flips / (len(seq) - 1) if len(seq) > 1 else 0.0
        e = reg.get(name)
        if all(x == "fail" for x in seq):
            add("always_failing", name, f"{len(seq)} runs all fail")
        elif flips and e is None:
            add("unregistered_flaky", name,
                f"{flips} flips/{len(seq)} runs, flip_rate {flip_pct:.1f}%")
        if e is not None:
            if len(seq) < a.min_runs:
                add("insufficient_history", name,
                    f"{len(seq)} runs < {a.min_runs}")
            elif flips == 0 and not all(x == "fail" for x in seq):
                add("stable_quarantine", name,
                    f"0 flips/{len(seq)} runs: unquarantine")
            budget = e.get("max_flip_rate_pct", 20)
            if isinstance(budget, (int, float)) and flip_pct > budget:
                add("flip_rate_over", name,
                    f"flip_rate {flip_pct:.1f}% > {budget}%")

    for name in reg:
        if name not in seen:
            add("ghost_entry", name, "registered but no run history")

    verdict = "FAIL" if viol else "PASS"
    out = {"verdict": verdict, "violations": viol,
           "registered": len(reg), "tests": len(seen)}
    if a.json:
        print(json.dumps(out))
    else:
        print(verdict, f"registered={len(reg)} tests={len(seen)}")
        for v in viol:
            print(f"  {v['kind']} {v['name']} {v['detail']}")
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
