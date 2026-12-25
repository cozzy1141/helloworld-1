#!/usr/bin/env python3
"""Graceful-shutdown / drain gate (shadow default).

Registry: {"entries":[{name,owner,drain_timeout_ms,
                       reject_new?=true,readiness_drop_required?=false}]}
  On shutdown_signal the component must stop admitting new work
  (reject_new), drop readiness so the LB stops routing to it
  (readiness_drop_required), finish in-flight work, and exit within
  drain_timeout_ms. Force-kill is sanctioned only after that budget.
Observations: {"events":[{component,ts_ms,
    kind:"admitted"|"completed"|"rejected"|"shutdown_signal"|
         "readiness_dropped"|"force_killed"|"exited"}]}
  Replayed per component in input order; in-flight = admitted minus
  completed. A second shutdown_signal is escalation, not a violation.
Violations: admitted_during_drain (new work accepted after the signal:
  drain never converges) / exit_with_inflight (clean exit dropping
  in-flight work) / drain_timeout_exceeded (exit past budget) /
  force_kill_before_timeout (killed before the drain budget elapsed) /
  force_kill_without_signal / readiness_not_dropped (exited while the
  LB still routed to it) / stuck_draining (past budget, never exited) /
  drain_incomplete (window ends mid-drain: UNKNOWN, never PASS) /
  inflight_underflow / exit_without_signal (exit with no drain at all) /
  event_after_exit / unregistered_component / unknown_kind (UNKNOWN,
  never PASS) / timestamp_regression / ghost_entry / duplicate /
  missing_fields.
shadow rc0, --enforce rc1 on violations, missing/bad input or empty
observations rc2 UNKNOWN (no fake green).
"""
import argparse, json, sys

KINDS = ("admitted", "completed", "rejected", "shutdown_signal",
         "readiness_dropped", "force_killed", "exited")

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
                or not pos(e.get("drain_timeout_ms")):
            add("missing_fields", name or "?",
                "name/owner/drain_timeout_ms>0 required")
            continue
        reg[name] = e

    state = {n: {"inflight": 0, "phase": "running", "signal_ts": None,
                 "readiness_dropped": False, "last_ts": None,
                 "seen": False}
             for n in reg}
    for ev in events:
        if not isinstance(ev, dict):
            add("missing_fields", "?", "event not an object")
            continue
        name, kind, ts = ev.get("component"), ev.get("kind"), ev.get("ts_ms")
        if name not in reg:
            add("unregistered_component", name or "?")
            continue
        if kind not in KINDS or not isinstance(ts, (int, float)) \
                or isinstance(ts, bool):
            add("unknown_kind", name, f"kind={kind!r} ts_ms={ts!r}")
            continue
        st, cfg = state[name], reg[name]
        st["seen"] = True
        if st["last_ts"] is not None and ts < st["last_ts"]:
            add("timestamp_regression", name, f"{ts} < {st['last_ts']}")
        st["last_ts"] = ts
        if st["phase"] == "exited":
            add("event_after_exit", name, f"{kind} after exit")
            continue
        budget = cfg["drain_timeout_ms"]
        if kind == "admitted":
            if st["phase"] == "draining" and cfg.get("reject_new", True):
                add("admitted_during_drain", name,
                    f"admitted {ts - st['signal_ts']}ms after signal")
            st["inflight"] += 1
        elif kind == "completed":
            if st["inflight"] <= 0:
                add("inflight_underflow", name, "completed, none in flight")
            else:
                st["inflight"] -= 1
        elif kind == "rejected":
            pass  # expected while draining, harmless while running
        elif kind == "shutdown_signal":
            if st["phase"] == "running":
                st["phase"] = "draining"
                st["signal_ts"] = ts
            # second signal = escalation, not a violation
        elif kind == "readiness_dropped":
            st["readiness_dropped"] = True
        elif kind == "force_killed":
            if st["signal_ts"] is None:
                add("force_kill_without_signal", name,
                    "killed with no shutdown signal, no drain chance")
            elif ts - st["signal_ts"] < budget:
                add("force_kill_before_timeout", name,
                    f"killed {ts - st['signal_ts']}ms into "
                    f"{budget}ms drain budget")
            st["phase"] = "exited"
        else:  # exited
            if st["signal_ts"] is None:
                add("exit_without_signal", name,
                    "exited without shutdown signal/drain")
            else:
                if ts - st["signal_ts"] > budget:
                    add("drain_timeout_exceeded", name,
                        f"drained {ts - st['signal_ts']}ms > "
                        f"{budget}ms budget")
                if cfg.get("readiness_drop_required") \
                        and not st["readiness_dropped"]:
                    add("readiness_not_dropped", name,
                        "exited while readiness still up")
            if st["inflight"] > 0:
                add("exit_with_inflight", name,
                    f"exited with {st['inflight']} in flight")
            st["phase"] = "exited"

    for name, st in state.items():
        if not st["seen"]:
            add("ghost_entry", name, "registered, never observed")
        elif st["phase"] == "draining":
            elapsed = (st["last_ts"] or st["signal_ts"]) - st["signal_ts"]
            if elapsed > reg[name]["drain_timeout_ms"]:
                add("stuck_draining", name,
                    f"still draining {elapsed}ms after signal, "
                    f"budget {reg[name]['drain_timeout_ms']}ms")
            else:
                add("drain_incomplete", name,
                    "window ends mid-drain, outcome UNKNOWN")

    verdict = "FAIL" if viol else "PASS"
    print(json.dumps({"verdict": verdict, "violations": viol,
                      "components": len(reg), "events": len(events)}))
    return 1 if (viol and a.enforce) else 0

if __name__ == "__main__":
    sys.exit(main())
