#!/usr/bin/env python3
"""Rate-limit / backpressure gate (shadow default).

Registry: {"entries":[{name,owner,rate_per_sec,burst,
                       queue_max?,max_wait_ms?,retry_after_required?}]}
  Token bucket: starts full at burst, refills rate_per_sec, never
  banks above burst. queue_max (default 0) bounds the backpressure
  queue; max_wait_ms bounds how long a queued call may wait.
  retry_after_required means every rejection must tell the caller
  when to come back (shed with a signal, not a silent wall).
Observations: {"events":[{limiter,ts_ms,
                          kind:"admitted"|"rejected"|"queued"|"dequeued",
                          cost?=1,retry_after_ms?,wait_ms?}]}
  Replayed per limiter in input order. admitted/dequeued consume
  cost tokens; queued/dequeued move queue depth.
Violations: over_admission (admitted past the bucket: the limiter
exists but does not limit) / unjustified_reject (rejected while
tokens or queue room were available: shedding without pressure) /
missing_retry_after / queue_overflow (depth past queue_max:
unbounded queue, backpressure failure) / queue_underflow /
queue_wait_exceeded / cost_exceeds_burst (a call that can never be
admitted) / unregistered_limiter / unknown_kind (UNKNOWN, never
PASS) / timestamp_regression / ghost_entry / duplicate /
missing_fields.
shadow rc0, --enforce rc1 on violations, missing/bad input or empty
observations rc2 UNKNOWN (no fake green).
"""
import argparse, json, sys

EPS = 1e-9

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

def nonneg(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0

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
                or not pos(e.get("rate_per_sec")) \
                or not pos(e.get("burst")) \
                or ("queue_max" in e and not nonneg(e["queue_max"])) \
                or ("max_wait_ms" in e and not pos(e["max_wait_ms"])):
            add("missing_fields", name or "?",
                "name/owner/rate_per_sec>0/burst>0 required")
            continue
        reg[name] = e

    state = {n: {"tokens": float(cfg["burst"]), "depth": 0,
                 "last_ts": None, "seen": False}
             for n, cfg in reg.items()}
    for ev in events:
        if not isinstance(ev, dict):
            add("missing_fields", "?", "event not an object")
            continue
        name, kind, ts = ev.get("limiter"), ev.get("kind"), ev.get("ts_ms")
        if name not in reg:
            add("unregistered_limiter", name or "?")
            continue
        cost = ev.get("cost", 1)
        if kind not in ("admitted", "rejected", "queued", "dequeued") \
                or not isinstance(ts, (int, float)) \
                or isinstance(ts, bool) or not pos(cost):
            add("unknown_kind", name,
                f"kind={kind!r} ts_ms={ts!r} cost={cost!r}")
            continue
        st, cfg = state[name], reg[name]
        st["seen"] = True
        if st["last_ts"] is not None and ts < st["last_ts"]:
            add("timestamp_regression", name, f"{ts} < {st['last_ts']}")
        if st["last_ts"] is not None and ts > st["last_ts"]:
            refill = cfg["rate_per_sec"] * (ts - st["last_ts"]) / 1000.0
            st["tokens"] = min(float(cfg["burst"]), st["tokens"] + refill)
        st["last_ts"] = ts
        if cost > cfg["burst"] + EPS:
            add("cost_exceeds_burst", name,
                f"cost {cost} > burst {cfg['burst']}, never admissible")
        if kind in ("admitted", "dequeued"):
            if kind == "dequeued":
                if st["depth"] <= 0:
                    add("queue_underflow", name, "dequeue from empty queue")
                else:
                    st["depth"] -= 1
                wait = ev.get("wait_ms")
                if pos(cfg.get("max_wait_ms")) and nonneg(wait) \
                        and wait > cfg["max_wait_ms"]:
                    add("queue_wait_exceeded", name,
                        f"waited {wait}ms > max {cfg['max_wait_ms']}ms")
            if st["tokens"] + EPS < cost:
                add("over_admission", name,
                    f"admitted cost {cost} with {st['tokens']:.3f} tokens")
                st["tokens"] = 0.0
            else:
                st["tokens"] -= cost
        elif kind == "queued":
            st["depth"] += 1
            if st["depth"] > cfg.get("queue_max", 0):
                add("queue_overflow", name,
                    f"depth {st['depth']} > queue_max "
                    f"{cfg.get('queue_max', 0)}")
        else:  # rejected
            if st["tokens"] + EPS >= cost \
                    or st["depth"] < cfg.get("queue_max", 0):
                add("unjustified_reject", name,
                    f"rejected with {st['tokens']:.3f} tokens, "
                    f"depth {st['depth']}/{cfg.get('queue_max', 0)}")
            if cfg.get("retry_after_required") \
                    and not pos(ev.get("retry_after_ms")):
                add("missing_retry_after", name,
                    "rejected without retry_after_ms")

    for name, st in state.items():
        if not st["seen"]:
            add("ghost_entry", name, "registered, never observed")

    verdict = "FAIL" if viol else "PASS"
    print(json.dumps({"verdict": verdict, "violations": viol,
                      "limiters": len(reg), "events": len(events)}))
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
