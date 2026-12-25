#!/usr/bin/env python3
"""Circuit-breaker / degradation gate (shadow default).

Registry: {"entries":[{name,owner,failure_threshold,cooldown_ms,
                       fallback?,fallback_required?}]}
  failure_threshold>0 consecutive failures open the breaker;
  cooldown_ms>0 is how long it stays open before a half-open probe
  may be admitted. fallback_required means every rejection must
  serve the named fallback (degrade, never silently drop).
Observations: {"events":[{breaker,ts_ms,
                          kind:"success"|"failure"|"rejected",
                          fallback_used?}]}
  Replayed per breaker in input order as a state machine:
  closed --(threshold consecutive failures)--> open
  open   --(cooldown elapsed, probe success)--> closed
  open   --(cooldown elapsed, probe failure)--> open (fresh cooldown)
Violations: admitted_while_open (call let through before cooldown:
the breaker exists but does not break) / stuck_open (observation
window runs past cooldown with no probe: recovery never tested,
degradation becomes permanent) / rejected_while_closed (shedding
load with no failure evidence) / fallback_missing
(fallback_required but no fallback named) / fallback_not_used
(rejected without serving fallback) / unregistered_breaker /
unknown_kind (UNKNOWN, never PASS) / timestamp_regression /
ghost_entry / duplicate / missing_fields.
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

def pos(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", required=True)
    ap.add_argument("--observations", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    try:
        entries = load(a.registry, "entries", allow_empty=True)
        events = load(a.observations, "events")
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
                or not pos(e.get("failure_threshold")) \
                or not pos(e.get("cooldown_ms")):
            add("missing_fields", name or "?",
                "name/owner/failure_threshold>0/cooldown_ms>0 required")
            continue
        reg[name] = e
        if e.get("fallback_required") and not text(e.get("fallback")):
            add("fallback_missing", name,
                "fallback_required but no fallback named")

    state = {n: {"open_since": None, "consec": 0, "last_ts": None,
                 "seen": False} for n in reg}
    window_end = None
    for ev in events:
        if not isinstance(ev, dict):
            add("missing_fields", "?", "event not an object")
            continue
        name, kind, ts = ev.get("breaker"), ev.get("kind"), ev.get("ts_ms")
        if name not in reg:
            add("unregistered_breaker", name or "?")
            continue
        if kind not in ("success", "failure", "rejected") \
                or not isinstance(ts, (int, float)) \
                or isinstance(ts, bool):
            add("unknown_kind", name, f"kind={kind!r} ts_ms={ts!r}")
            continue
        st, cfg = state[name], reg[name]
        st["seen"] = True
        if st["last_ts"] is not None and ts < st["last_ts"]:
            add("timestamp_regression", name,
                f"{ts} < {st['last_ts']}")
        st["last_ts"] = ts
        window_end = ts if window_end is None else max(window_end, ts)
        if st["open_since"] is not None:
            if kind == "rejected":
                if cfg.get("fallback_required") \
                        and ev.get("fallback_used") is not True:
                    add("fallback_not_used", name,
                        "rejected without serving fallback")
                continue
            if ts < st["open_since"] + cfg["cooldown_ms"]:
                add("admitted_while_open", name,
                    f"admitted at {ts}, open since {st['open_since']}, "
                    f"cooldown {cfg['cooldown_ms']}")
                continue
            # half-open probe
            if kind == "success":
                st["open_since"], st["consec"] = None, 0
            else:
                st["open_since"] = ts
            continue
        if kind == "rejected":
            add("rejected_while_closed", name,
                "shedding load with breaker closed")
        elif kind == "success":
            st["consec"] = 0
        else:
            st["consec"] += 1
            if st["consec"] >= cfg["failure_threshold"]:
                st["open_since"] = ts

    for name, st in state.items():
        if not st["seen"]:
            add("ghost_entry", name, "registered, never observed")
        elif st["open_since"] is not None and window_end is not None \
                and window_end > st["open_since"] + reg[name]["cooldown_ms"]:
            add("stuck_open", name,
                f"open since {st['open_since']}, window ends "
                f"{window_end}, no probe admitted")

    verdict = "FAIL" if viol else "PASS"
    print(json.dumps({"verdict": verdict, "violations": viol,
                      "breakers": len(reg), "events": len(events)}))
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
