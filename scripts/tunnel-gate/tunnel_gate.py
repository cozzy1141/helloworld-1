#!/usr/bin/env python3
"""Transcript incremental-cursor shadow->on enable gate (PLAN §0:20).

BRIDGE_TRANSCRIPT_INCREMENTAL currently runs shadow-only (metering, no
effect). This gate decides from one shadow metering window whether it is
safe to flip on:

  enable  iff  saving_rate = 1 - incremental/full >= threshold (default 0.5)
           and missed_bytes == 0            (any miss = data loss, hard FAIL)
           and cursor_saved_rate == 1       (every cursor persisted)
           and rotation_samples >= 1        (rotation path actually exercised)

Insufficient samples or missing fields => UNKNOWN (never fill 0, never
judge enable). rc: enable=0, no_enable=1, unknown=3.

Input rows (JSON list): session_id, full_bytes, incremental_bytes,
cursor_saved (bool), rotation_detected (bool), missed_bytes.
CLI: tunnel_gate.py [rows.json]  (stdin when omitted); prints verdict JSON.
"""

import json
import sys

REQUIRED = (
    "session_id",
    "full_bytes",
    "incremental_bytes",
    "cursor_saved",
    "rotation_detected",
    "missed_bytes",
)

DEFAULT_SAVING_THRESHOLD = 0.5
DEFAULT_MIN_SAMPLES = 10


def evaluate(rows, saving_threshold=DEFAULT_SAVING_THRESHOLD,
             min_samples=DEFAULT_MIN_SAMPLES):
    """Return (verdict, metrics, rc)."""
    metrics = {"samples": len(rows) if rows else 0, "reasons": []}
    if not rows or len(rows) < min_samples:
        metrics["reasons"].append("insufficient_samples")
        return "unknown", metrics, 3
    for r in rows:
        if not isinstance(r, dict) or any(k not in r for k in REQUIRED):
            metrics["reasons"].append("missing_field")
            return "unknown", metrics, 3

    full = sum(r["full_bytes"] for r in rows)
    inc = sum(r["incremental_bytes"] for r in rows)
    missed = sum(r["missed_bytes"] for r in rows)
    saved = sum(1 for r in rows if r["cursor_saved"])
    rotation = sum(1 for r in rows if r["rotation_detected"])

    if full <= 0:
        metrics["reasons"].append("zero_full_bytes")
        return "unknown", metrics, 3

    metrics.update(
        full_bytes=full,
        incremental_bytes=inc,
        saving_rate=1 - inc / full,
        missed_bytes=missed,
        cursor_saved_rate=saved / len(rows),
        rotation_samples=rotation,
    )

    if missed > 0:
        metrics["reasons"].append("missed_bytes")
    if metrics["saving_rate"] < saving_threshold:
        metrics["reasons"].append("saving_rate")
    if metrics["cursor_saved_rate"] < 1.0:
        metrics["reasons"].append("cursor_saved_rate")
    if rotation < 1:
        metrics["reasons"].append("rotation_samples")

    if metrics["reasons"]:
        return "no_enable", metrics, 1
    return "enable", metrics, 0


def main(argv):
    if len(argv) > 1:
        with open(argv[1], encoding="utf-8") as f:
            rows = json.load(f)
    else:
        rows = json.load(sys.stdin)
    verdict, metrics, rc = evaluate(rows)
    print(json.dumps({"verdict": verdict, "metrics": metrics}, ensure_ascii=False))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))
