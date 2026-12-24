#!/usr/bin/env python3
"""Broker packfile-invariant machine gate (PLAN §0:12).

Invariant: the broker never proxies packfiles. Direct fetch closed the loop
(2026-12-23), so a fetch pack travelling via the broker is a regression and
FAILs. Push still goes via broker ref_allow (push-direct unsolved), so push
pack bytes via broker are a known residual: counted and reported, not FAIL.
Direct (non-broker) pack bytes are not counted against the invariant.

Combined mode: pass "slo_decision" from the SLO gate
(u2-slo-gate-20261225-0340/slo_gate.py: allow/alert/stop_dispatch/unknown)
and this gate merges both into one verdict/rc, strictest wins. No cross-
package import; the caller runs both gates and feeds the decision in.

Input JSON (stdin or evaluate() dict):
  {"events": [{"op": "fetch"|"push", "via_broker": bool,
               "pack_bytes": int, "session_id": str, "repo": str,
               "ts": str}, ...],
   "slo_decision": "allow"|"alert"|"stop_dispatch"|"unknown"}  # optional

Verdict/rc: PASS=0, FAIL=1, ALERT=2 (SLO alert only), UNKNOWN=3.
Empty input, missing fields, or unknown op/decision => UNKNOWN, never
treated as zero/PASS.
"""

from __future__ import annotations

import json
import sys

# strictness rank: higher wins. FAIL > UNKNOWN > ALERT > PASS.
_RANK = {"PASS": 0, "ALERT": 1, "UNKNOWN": 2, "FAIL": 3}
_RC = {"PASS": 0, "FAIL": 1, "ALERT": 2, "UNKNOWN": 3}
_SLO_VERDICT = {
    "allow": "PASS",
    "alert": "ALERT",
    "stop_dispatch": "FAIL",
    "unknown": "UNKNOWN",
}


def evaluate(payload: dict) -> dict:
    result = {
        "verdict": "UNKNOWN",
        "rc": 3,
        "events_total": 0,
        "malformed_events": 0,
        "fetch_pack_via_broker_events": 0,
        "fetch_pack_via_broker_bytes": 0,
        "known_residual_events": 0,
        "residual_bytes": 0,
        "direct_pack_bytes": 0,
        "slo_decision": None,
        "reason": "",
    }
    if not isinstance(payload, dict):
        result["reason"] = "payload not an object"
        return result

    events = payload.get("events")
    slo = payload.get("slo_decision")
    result["slo_decision"] = slo

    if not isinstance(events, list) or not events:
        result["reason"] = "no events: invariant unproven, not PASS"
        return result

    result["events_total"] = len(events)
    for e in events:
        if not isinstance(e, dict):
            result["malformed_events"] += 1
            continue
        op = e.get("op")
        via = e.get("via_broker")
        pack = e.get("pack_bytes")
        if op not in ("fetch", "push") or not isinstance(via, bool) \
                or not isinstance(pack, int) or isinstance(pack, bool) or pack < 0:
            result["malformed_events"] += 1
            continue
        if pack == 0:
            continue
        if not via:
            result["direct_pack_bytes"] += pack
        elif op == "fetch":
            result["fetch_pack_via_broker_events"] += 1
            result["fetch_pack_via_broker_bytes"] += pack
        else:  # push via broker: known residual until push-direct lands
            result["known_residual_events"] += 1
            result["residual_bytes"] += pack

    if result["fetch_pack_via_broker_events"] > 0:
        verdict = "FAIL"
        reason = "fetch pack via broker: invariant broken (direct fetch regressed)"
    elif result["malformed_events"] > 0:
        verdict = "UNKNOWN"
        reason = "malformed events present: coverage unproven, not PASS"
    else:
        verdict = "PASS"
        reason = "no fetch pack via broker"
        if result["known_residual_events"]:
            reason += "; push pack via broker counted as known residual"

    if slo is not None:
        slo_verdict = _SLO_VERDICT.get(slo)
        if slo_verdict is None:
            slo_verdict = "UNKNOWN"
            reason += f"; unrecognized slo_decision={slo!r}"
        if _RANK[slo_verdict] > _RANK[verdict]:
            verdict = slo_verdict
            reason += f"; slo_decision={slo} stricter"

    result["verdict"] = verdict
    result["rc"] = _RC[verdict]
    result["reason"] = reason
    return result


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        print(json.dumps({"verdict": "UNKNOWN", "rc": 3,
                          "reason": "stdin not valid JSON"}))
        return 3
    result = evaluate(payload)
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main())
