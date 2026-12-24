#!/usr/bin/env python3
"""Trace span closure gate (PLAN §0:38).

Input: span rows {trace_id, span_id, parent_span_id, stage,
ts_start, ts_end, status}. Stages e.g. dispatch/spawn/checkout/run/
settle/merge/deploy/enable.

Checks per trace: exactly the parent chain must close (a root span with
parent_span_id null/empty, every other parent present in the same
trace); required stages present; time order (end>=start, child inside
parent interval when both known).

Five metrics: trace_complete_rate, broken_chain_count,
missing_stage_count, stage_duration_p50/p95, unknown_ratio
(rows missing required fields / total rows). Missing fields are never
filled with 0: a row missing trace_id/span_id/stage/ts_start/ts_end is
UNKNOWN and excluded from traces; no valid traces -> verdict UNKNOWN.

rc: PASS=0 FAIL=1 UNKNOWN=3.
CLI: python3 trace_gate.py spans.json [--required dispatch,spawn,settle]
"""
from __future__ import annotations

import json
import math
import sys

DEFAULT_REQUIRED = ["dispatch", "spawn", "settle"]
REQUIRED_FIELDS = ("trace_id", "span_id", "stage", "ts_start", "ts_end")


def _percentile(sorted_vals, q):
    if not sorted_vals:
        return None
    idx = max(0, math.ceil(q * len(sorted_vals)) - 1)
    return sorted_vals[idx]


def evaluate(rows, required_stages=None):
    required = list(required_stages or DEFAULT_REQUIRED)
    rows = rows or []
    total = len(rows)
    valid, unknown_rows = [], 0
    for r in rows:
        if not isinstance(r, dict) or any(r.get(f) in (None, "") for f in REQUIRED_FIELDS):
            unknown_rows += 1
            continue
        valid.append(r)
    unknown_ratio = (unknown_rows / total) if total else None

    traces = {}
    for r in valid:
        traces.setdefault(r["trace_id"], []).append(r)

    broken = missing_stages = time_violations = complete = 0
    durations = []
    problems = []
    for tid, spans in traces.items():
        by_id = {s["span_id"]: s for s in spans}
        trace_ok = True
        roots = [s for s in spans if s.get("parent_span_id") in (None, "")]
        if len(roots) != 1:
            broken += 1
            trace_ok = False
            problems.append(f"{tid}: roots={len(roots)}")
        for s in spans:
            durations.append(s["ts_end"] - s["ts_start"])
            if s["ts_end"] < s["ts_start"]:
                time_violations += 1
                trace_ok = False
                problems.append(f"{tid}/{s['span_id']}: end<start")
            parent_id = s.get("parent_span_id")
            if parent_id in (None, ""):
                continue
            parent = by_id.get(parent_id)
            if parent is None:
                broken += 1
                trace_ok = False
                problems.append(f"{tid}/{s['span_id']}: orphan parent={parent_id}")
                continue
            if s["ts_start"] < parent["ts_start"] or s["ts_end"] > parent["ts_end"]:
                time_violations += 1
                trace_ok = False
                problems.append(f"{tid}/{s['span_id']}: outside parent interval")
        present = {s["stage"] for s in spans}
        missing = [st for st in required if st not in present]
        if missing:
            missing_stages += len(missing)
            trace_ok = False
            problems.append(f"{tid}: missing stages {missing}")
        if trace_ok:
            complete += 1

    durations.sort()
    metrics = {
        "trace_count": len(traces),
        "trace_complete_rate": (complete / len(traces)) if traces else None,
        "broken_chain_count": broken,
        "missing_stage_count": missing_stages,
        "time_violation_count": time_violations,
        "stage_duration_p50": _percentile(durations, 0.50),
        "stage_duration_p95": _percentile(durations, 0.95),
        "unknown_ratio": unknown_ratio,
        "unknown_rows": unknown_rows,
        "total_rows": total,
    }
    if not traces:
        verdict, rc = "UNKNOWN", 3
    elif broken or missing_stages or time_violations:
        verdict, rc = "FAIL", 1
    else:
        verdict, rc = "PASS", 0
    return {"verdict": verdict, "rc": rc, "metrics": metrics, "problems": problems}


def main(argv):
    if len(argv) < 2:
        print("usage: trace_gate.py spans.json [--required a,b,c]", file=sys.stderr)
        return 3
    required = None
    if "--required" in argv:
        required = argv[argv.index("--required") + 1].split(",")
    with open(argv[1], encoding="utf-8") as f:
        rows = json.load(f)
    result = evaluate(rows, required)
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv))
