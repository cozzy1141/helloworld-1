#!/usr/bin/env python3
"""SHADOW_HOLD判定器: validate a trunk_caller result's shadow invariants.

Independent of caller internals: checks the emitted JSON only.
HOLD (UNKNOWN) must carry missing_evidence or a named reason, must not
eject / suggest FF / claim counts; no verdict may be dispatchable
(task 状态 ready, push 状态 queued) or claim applied/ff/pushed/enable.
Exit 0 ok / 3 violations (UNKNOWN-class, never PASS-by-default).
"""
import argparse, json, sys
from pathlib import Path

def check_result(r):
    v = []
    if not isinstance(r, dict):
        return {"ok": False, "violations": ["result_not_object"]}
    if r.get("shadow") is not True:
        v.append("shadow_not_true")
    for k in ("applied", "ff_executed", "pushed", "enable_executed", "real_executed"):
        if r.get(k) is not False:
            v.append(f"{k}_not_false")
    verdict, action = r.get("verdict"), r.get("action")
    if verdict not in ("PASS", "FAIL", "UNKNOWN"):
        v.append(f"bad_verdict:{verdict!r}")
    if verdict == "UNKNOWN":
        if action != "SHADOW_HOLD":
            v.append(f"unknown_action_not_hold:{action!r}")
        if r.get("eject"):
            v.append("hold_with_eject")
        if r.get("ff_suggestion"):
            v.append("hold_with_ff_suggestion")
        if r.get("green_prefix_len") is not None:
            v.append("hold_green_prefix_not_null")
        if not (r.get("missing_evidence") or r.get("reasons")):
            v.append("hold_without_missing_evidence_or_reason")
    if verdict == "PASS" and not r.get("enabled"):
        v.append("pass_while_disabled")
    if r.get("enabled_raw") and r.get("mode") != "shadow" and verdict == "PASS":
        v.append("pass_mode_not_shadow")
    row, entry = r.get("task_row") or {}, r.get("push_entry") or {}
    if row.get("状态") == "ready":
        v.append("task_row_ready_dispatchable")
    if entry.get("状态") == "queued":
        v.append("push_entry_queued_dispatchable")
    if entry.get("状态") not in ("shadow_pass", "shadow_fail", "shadow_hold"):
        v.append(f"push_entry_bad_state:{entry.get('状态')!r}")
    for name, obj, key in (("task_row", row, "id"), ("push_entry", entry, "包名")):
        if not str(obj.get(key, "")).startswith("trunk-shadow:"):
            v.append(f"{name}_not_namespaced")
    if verdict == "UNKNOWN" and entry.get("状态") != "shadow_hold":
        v.append("unknown_entry_not_shadow_hold")
    return {"ok": not v, "violations": v, "verdict": verdict, "action": action,
            "event_id": r.get("event_id"), "句柄": r.get("句柄")}

def main(argv=None):
    ap = argparse.ArgumentParser(); ap.add_argument("--result", required=True)
    a = ap.parse_args(argv)
    try:
        r = json.loads(Path(a.result).read_text(encoding="utf-8"))
    except Exception as exc:
        print(json.dumps({"ok": False, "violations": [f"bad_result:{exc}"][:200]}))
        return 3
    out = check_result(r)
    print(json.dumps(out, ensure_ascii=False))
    return 0 if out["ok"] else 3

if __name__ == "__main__":
    sys.exit(main())
