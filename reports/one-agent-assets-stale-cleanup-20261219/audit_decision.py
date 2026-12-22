#!/usr/bin/env python3
"""Read-only decision audit for one-agent public/assets stale wave3 cleanup.

Combines:
  - main live closure (index.html + logs.html)
  - main rollback closures (previous live + README rollback entry)
  - beta live/rollback closure union (all maximal wave3 closures in beta)
  - CI pinned assets (deploy.yml / .cnb.yml)
  - external textual references outside public/assets

Only wave3-app-* files are eligible for deletion. A file is deleted only when
it is outside every closure above, not CI-pinned, and not referenced from any
file outside its own stale closure. Everything else is kept.

Usage (from repo root):
  python3 reports/one-agent-assets-stale-cleanup-20261219/audit_decision.py \
    --beta-public /tmp/oa-assets-20261219-01a28a62/beta_extract/public \
    --beta-commit e158376 --out /tmp/oa-assets-20261219-01a28a62/evidence.json
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from audit_assets import build_graph, closure, list_files, sha256  # noqa: E402

WAVE3 = "assets/wave3-app-"
# entries retained for rollback: previous live entry and README-documented one
MAIN_ROLLBACK_ENTRIES = ["assets/index-839347bd86.js", "assets/index-bae96fb698.js"]


def maximal_closures(graph, files, prefix):
    subset = [f for f in files if f.startswith(prefix)]
    by_closure = {}
    for f in subset:
        by_closure.setdefault(frozenset(closure(graph, f)), []).append(f)
    return {c: sorted(v) for c, v in by_closure.items() if len(c) > 1}


def git_text_refs(pattern):
    """Tracked-file references outside public/assets. Returns (all, non_reports)."""
    cmd = ["git", "grep", "-l", "--fixed-strings", pattern, "--", ".", ":!public/assets"]
    try:
        all_refs = subprocess.run(cmd, capture_output=True, text=True, check=False).stdout.split()
    except OSError:
        all_refs = []
    non_reports = [p for p in all_refs if not p.startswith("reports/")]
    return sorted(all_refs), sorted(non_reports)


def ci_pins(paths):
    pins = set()
    for path in paths:
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8", errors="ignore") as f:
            text = f.read()
        for token in ("public/assets/",):
            start = 0
            while True:
                i = text.find(token, start)
                if i < 0:
                    break
                j = i + len(token)
                while j < len(text) and (text[j].isalnum() or text[j] in "._-"):
                    j += 1
                pins.add(text[i + len(token):j])
                start = j
    return sorted(pins)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--main-public", default="public")
    ap.add_argument("--beta-public", required=True)
    ap.add_argument("--beta-commit", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    main_files = list_files(args.main_public)
    main_graph = build_graph(args.main_public, main_files)
    main_live_entries = ["index.html", "logs.html"]
    main_live = {}
    for e in main_live_entries:
        main_live[e] = sorted(closure(main_graph, e))
    main_rollback = {}
    for e in MAIN_ROLLBACK_ENTRIES:
        main_rollback[e] = sorted(closure(main_graph, e)) if e in main_graph else None
    main_live_union = set().union(*(set(v) for v in main_live.values()))
    main_rollback_union = set().union(*(set(v) for v in main_rollback.values() if v))

    beta_files = list_files(args.beta_public)
    beta_graph = build_graph(args.beta_public, beta_files)
    beta_index = sorted(closure(beta_graph, "index.html"))
    beta_logs = sorted(closure(beta_graph, "logs.html"))
    beta_max = maximal_closures(beta_graph, beta_files, WAVE3)
    beta_union = set().union(*beta_max) if beta_max else set()
    beta_wave3_union = {f for f in beta_union if f.startswith(WAVE3)}
    beta_wave3_all = {f for f in beta_files if f.startswith(WAVE3)}

    pins = ci_pins([".github/workflows/deploy.yml", ".cnb.yml"])
    main_wave3 = sorted(f for f in main_files if f.startswith(WAVE3))

    # the old committed wave3 closure (root = BZ) used for the outside-reference check
    old_closure = set(closure(main_graph, "assets/wave3-app-BZUnn3qe.js"))

    incoming = {f: set() for f in main_files}
    for src, dsts in main_graph.items():
        for dst in dsts:
            incoming[dst].add(src)

    decisions = []
    for rel in main_wave3:
        full = os.path.join(args.main_public, rel)
        all_refs, non_report_refs = git_text_refs(os.path.basename(rel))
        outside_inbound = sorted(incoming[rel] - old_closure)
        reasons = []
        keep = False
        if rel in main_live_union:
            keep = True
            reasons.append("main live closure")
        if rel in main_rollback_union:
            keep = True
            reasons.append("main rollback closure")
        if rel in beta_wave3_union:
            keep = True
            reasons.append("beta live/rollback closure union")
        if os.path.basename(rel) in pins:
            keep = True
            reasons.append("CI pinned")
        if non_report_refs:
            keep = True
            reasons.append("referenced outside public/assets: " + ", ".join(non_report_refs))
        if outside_inbound:
            keep = True
            reasons.append("referenced by asset outside old closure: " + ", ".join(outside_inbound))
        if not reasons:
            reasons.append("outside all live/rollback closures, not CI pinned, no outside refs")
        decisions.append({
            "file": rel,
            "size": os.path.getsize(full),
            "sha256": sha256(full),
            "in_main_live": rel in main_live_union,
            "in_main_rollback": rel in main_rollback_union,
            "in_beta_union": rel in beta_wave3_union,
            "ci_pinned": os.path.basename(rel) in pins,
            "text_refs_all": all_refs,
            "text_refs_non_reports": non_report_refs,
            "referenced_by_outside_old_closure": outside_inbound,
            "decision": "keep" if keep else "delete",
            "reasons": reasons,
        })

    result = {
        "main": {
            "entries": main_live_entries,
            "closure_sizes": {e: len(v) for e, v in main_live.items()},
            "closures": main_live,
            "rollback_entries": MAIN_ROLLBACK_ENTRIES,
            "rollback_closure_sizes": {e: (len(v) if v else None) for e, v in main_rollback.items()},
            "rollback_closures": main_rollback,
            "wave3_total": len(main_wave3),
            "old_wave3_closure_root": "assets/wave3-app-BZUnn3qe.js",
            "old_wave3_closure_size": len(old_closure),
        },
        "beta": {
            "commit": args.beta_commit,
            "file_count": len(beta_files),
            "index_closure_size": len(beta_index),
            "logs_closure_size": len(beta_logs),
            "wave3_total": len(beta_wave3_all),
            "maximal_wave3_closure_sizes": sorted(len(c) for c in beta_max),
            "union_wave3_count": len(beta_wave3_union),
            "wave3_outside_union": sorted(beta_wave3_all - beta_wave3_union),
        },
        "ci_pins": pins,
        "wave3_decisions": decisions,
        "delete": [d["file"] for d in decisions if d["decision"] == "delete"],
        "keep": [d["file"] for d in decisions if d["decision"] == "keep"],
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(json.dumps({
        "delete_count": len(result["delete"]),
        "delete_bytes": sum(d["size"] for d in decisions if d["decision"] == "delete"),
        "keep": result["keep"],
        "beta": result["beta"],
    }, indent=2))


if __name__ == "__main__":
    main()
