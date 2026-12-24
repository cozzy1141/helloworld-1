#!/usr/bin/env python3
"""Funnel evidence exporter: push-queue + uncovered ledger -> gate evidence.

Read-only. Maps each package in keeper-state/push-queue.json to one
three-rates-gate row (session_id/merged/true_row/claimed_done/intake_fields)
plus a funnel five-count. Unknown statuses are labelled UNKNOWN, never
guessed. No queue status evidences deployment or true rows, so deployed /
true_rows stay 0 here; those must come from deploy/true-row probes, not
from this exporter.

Status map (verified against live distribution 2026-12-25, 81 packs):
  merged_S3            -> merged   (merged to beta, S3 confirmed)
  merged_pr85_skip     -> merged   (already in main via PR, skip re-push)
  queued               -> settled  (green, queued for push/merge)
  queued_script        -> settled  (green, queued via script path)
  evidence_green       -> settled  (green evidence pack, not yet queued/merged)
  held_red             -> settled  (held, red; claimed_done=False)
  held                 -> settled  (held; claimed_done=False)
  held_red_superseded  -> settled  (superseded; flagged, excluded from green)
  anything else        -> UNKNOWN  (merged=None, counted separately)

Funnel five (stage counts, definitions fixed here):
  green       = queued + queued_script + evidence_green (green awaiting merge)
  queued      = queued + queued_script
  merged_beta = merged_S3 + merged_pr85_skip
  deployed    = 0 (no queue status evidences it)
  true_rows   = 0 (same)
Reconciliation: green-not-queued(evidence) + queued + merged + held +
superseded + unknown == total.
"""
from __future__ import annotations

import argparse
import collections
import json
import sys

STATUS_MAP = {
    "merged_S3": ("merged", {}),
    "merged_pr85_skip": ("merged", {}),
    "queued": ("settled", {}),
    "queued_script": ("settled", {}),
    "evidence_green": ("settled", {}),
    "held_red": ("settled", {"held": True}),
    "held": ("settled", {"held": True}),
    "held_red_superseded": ("settled", {"superseded": True}),
}

GREEN_STATUSES = ("queued", "queued_script", "evidence_green")
QUEUED_STATUSES = ("queued", "queued_script")
MERGED_STATUSES = ("merged_S3", "merged_pr85_skip")


def export_evidence(queue_doc, ledger=None):
    queue = (queue_doc or {}).get("queue") or []
    rows = []
    counts = collections.Counter()
    unknown_statuses = collections.Counter()
    for entry in queue:
        status = entry.get("状态")
        counts[status] += 1
        mapped = STATUS_MAP.get(status)
        if mapped is None:
            unknown_statuses[status] += 1
            rows.append({
                "session_id": entry.get("包名"),
                "state": "UNKNOWN",
                "raw_status": status,
                "merged": None,
                "true_row": False,
                "claimed_done": None,
                "intake_fields": bool(entry.get("sha256")),
                "held": False,
                "superseded": False,
            })
            continue
        state, flags = mapped
        rows.append({
            "session_id": entry.get("包名"),
            "state": state,
            "raw_status": status,
            "merged": state == "merged",
            "true_row": False,
            "claimed_done": state == "merged",
            "intake_fields": bool(entry.get("sha256")),
            "held": bool(flags.get("held")),
            "superseded": bool(flags.get("superseded")),
        })

    funnel = {
        "green": sum(counts[s] for s in GREEN_STATUSES),
        "queued": sum(counts[s] for s in QUEUED_STATUSES),
        "merged_beta": sum(counts[s] for s in MERGED_STATUSES),
        "deployed": 0,
        "true_rows": 0,
    }
    held = counts["held_red"] + counts["held"]
    superseded = counts["held_red_superseded"]
    unknown = sum(unknown_statuses.values())
    accounted = (funnel["green"] + funnel["merged_beta"] + held
                 + superseded + unknown)
    reconciliation = {
        "total": len(queue),
        "held": held,
        "superseded": superseded,
        "unknown": unknown,
        "accounted": accounted,
        "balanced": accounted == len(queue),
        "status_counts": dict(counts),
    }
    ledger_funnels = {}
    if ledger:
        for item in ledger.get("items") or []:
            if item.get("id") and isinstance(item.get("funnel"), dict):
                ledger_funnels[item["id"]] = item["funnel"]
    return {
        "rows": rows,
        "funnel": funnel,
        "reconciliation": reconciliation,
        "unknown_statuses": dict(unknown_statuses),
        "ledger_funnels": ledger_funnels,
        "notes": "deployed/true_rows not evidenced by queue status; "
                 "must come from deploy/true-row probes",
    }


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--queue", required=True)
    ap.add_argument("--ledger")
    ap.add_argument("--out")
    args = ap.parse_args(argv)
    with open(args.queue, encoding="utf-8") as f:
        queue_doc = json.load(f)
    ledger = None
    if args.ledger:
        with open(args.ledger, encoding="utf-8") as f:
            ledger = json.load(f)
    out = export_evidence(queue_doc, ledger)
    text = json.dumps(out, ensure_ascii=False, indent=1)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    print(json.dumps({"funnel": out["funnel"],
                      "reconciliation": out["reconciliation"]},
                     ensure_ascii=False))
    return 0 if out["reconciliation"]["balanced"] else 1


if __name__ == "__main__":
    sys.exit(main())
