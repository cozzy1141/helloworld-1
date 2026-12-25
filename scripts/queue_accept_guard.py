#!/usr/bin/env python3
"""queue-cancel 真行验收守卫：部署后证据 JSON 断言，缺证据 rc1、坏输入 rc2。"""
import json, sys
from datetime import datetime

def _ts(s):
    try: return datetime.fromisoformat(s)
    except Exception: return None

def evaluate(ev):
    if not isinstance(ev, dict): return ["evidence not object"]
    f = []
    dep, win = _ts(ev.get("deployed_at", "")), ev.get("window") or {}
    start, end = _ts(win.get("start", "")), _ts(win.get("end", ""))
    if not dep or not start or not end: f.append("missing deployed_at/window")
    elif start < dep or end <= start: f.append("window before deploy or empty")
    q = ev.get("queued_cancel") or {}
    if q.get("attempts", 0) < 1 or q.get("cancelled") != q.get("attempts"): f.append("queued not all cancelled")
    if q.get("propagation_ms_max", 10**9) > 5000: f.append("queued propagation >5s")
    if q.get("db_state_rows", 0) < q.get("attempts", 1): f.append("queued db rows missing")
    if q.get("notify_events") != q.get("attempts"): f.append("queued notify != attempts")
    r = ev.get("running_cancel") or {}
    if r.get("attempts", 0) < 1 or r.get("ack_cancelled") != r.get("attempts"): f.append("running ack missing")
    if r.get("cancel_requested_rows", 0) < r.get("attempts", 1): f.append("cancel_requested rows missing")
    if r.get("notify_events") != r.get("attempts"): f.append("running notify != attempts (dup/missing)")
    if r.get("propagation_ms_max", 10**9) > 30000: f.append("running propagation >30s")
    i = ev.get("idempotency") or {}
    if i.get("repeat_cancel_attempts", 0) < 1: f.append("no repeat-cancel drill")
    if i.get("new_events") != 0 or i.get("slot_releases_extra") != 0: f.append("repeat cancel not idempotent")
    t = ev.get("tombstone") or {}
    for k in ("enqueue_rejected", "claim_rejected", "heartbeat_rejected"):
        if t.get(k, 0) < 1: f.append(f"tombstone {k} not proven")
    if t.get("resurrected") != 0: f.append("tombstone resurrected")
    s = ev.get("slot_release") or {}
    if s.get("released", 0) < 1 or s.get("next_claimed", 0) < 1: f.append("slot not released/reclaimed")
    if s.get("double_release") != 0: f.append("double slot release")
    return f

def main(argv):
    if len(argv) != 2: print("usage: queue_accept_guard.py evidence.json"); return 2
    try:
        with open(argv[1]) as fh: ev = json.load(fh)
    except Exception as e:
        print(f"BAD INPUT: {e}"); return 2
    fails = evaluate(ev)
    if fails:
        print("FAIL"); [print(" -", x) for x in fails]; return 1
    print("PASS"); return 0

if __name__ == "__main__": sys.exit(main(sys.argv))
