#!/usr/bin/env python3
"""cred_events token-missing + bytes attribution report (PLAN §0:19).

Pure local: input is a JSON list of exported cred_events rows on stdin
(or --input FILE). Row shape assumption (align with the real table when
wiring): op / bytes_out / session_id / repo / ts (epoch seconds) /
deny_reason.

Rules:
- Classification: deny (deny_reason set) > empty_op (op missing/blank) >
  fetch / push / other.
- bytes coverage = rows with bytes_out > 0 / ALL rows. Deny and empty-op
  rows stay in the denominator; rows missing bytes_out are counted in
  missing_bytes_rows and also stay in the denominator.
- UNKNOWN never becomes 0: empty input -> coverage UNKNOWN; token-missing
  rate without usable ts span -> UNKNOWN, verdict unknown.
- Unattributed bytes (no session_id / repo) are reported, not dropped.

Verdict / rc: ok=0, alert=2 (token-missing rate over threshold),
unknown=3.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict

UNKNOWN = "UNKNOWN"


def _classify(r: dict) -> str:
    if r.get("deny_reason"):
        return "deny"
    op = (r.get("op") or "").strip()
    if not op:
        return "empty_op"
    if op in ("fetch", "push"):
        return op
    return "other"


def _top(counter: dict, key_name: str, limit: int = 10) -> list:
    return [{key_name: k, "bytes_out": v}
            for k, v in sorted(counter.items(), key=lambda kv: -kv[1])[:limit]]


def build_report(rows, token_missing_alert_per_hour: float = 100) -> dict:
    rows = list(rows or [])
    total = len(rows)
    counts = Counter(_classify(r) for r in rows)
    for k in ("fetch", "push", "deny", "empty_op", "other"):
        counts.setdefault(k, 0)

    missing_bytes = sum(1 for r in rows if r.get("bytes_out") is None)
    nonzero = sum(1 for r in rows if (r.get("bytes_out") or 0) > 0)
    coverage = (nonzero / total) if total else UNKNOWN

    per_session: dict = defaultdict(int)
    per_repo: dict = defaultdict(int)
    unattributed = 0
    for r in rows:
        b = r.get("bytes_out") or 0
        if b <= 0:
            continue
        sid, repo = r.get("session_id"), r.get("repo")
        if sid:
            per_session[sid] += b
        if repo:
            per_repo[repo] += b
        if not sid or not repo:
            unattributed += b

    tm_rows = [r for r in rows if r.get("deny_reason") == "token-missing"]
    ts_list = [r["ts"] for r in rows if isinstance(r.get("ts"), (int, float))]
    if tm_rows and len(ts_list) >= 2 and max(ts_list) > min(ts_list):
        span_h = (max(ts_list) - min(ts_list)) / 3600.0
        rate = len(tm_rows) / span_h
    elif not tm_rows and ts_list:
        rate = 0.0
    else:
        rate = UNKNOWN

    if total == 0 or rate == UNKNOWN:
        verdict = "unknown"
    elif rate > token_missing_alert_per_hour:
        verdict = "alert"
    else:
        verdict = "ok"

    return {
        "total": total,
        "counts": dict(counts),
        "token_missing_rows": len(tm_rows),
        "token_missing_per_hour": rate,
        "token_missing_alert_per_hour": token_missing_alert_per_hour,
        "bytes_coverage": coverage,
        "missing_bytes_rows": missing_bytes,
        "per_session_top": _top(per_session, "session_id"),
        "per_repo_top": _top(per_repo, "repo"),
        "unattributed_bytes": unattributed,
        "verdict": verdict,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", help="JSON file of rows (default: stdin)")
    ap.add_argument("--token-missing-alert-per-hour", type=float, default=100)
    args = ap.parse_args(argv)
    raw = open(args.input, encoding="utf-8").read() if args.input else sys.stdin.read()
    try:
        rows = json.loads(raw) if raw.strip() else []
    except json.JSONDecodeError as e:
        print(json.dumps({"verdict": "unknown", "error": f"bad json: {e}"}))
        return 3
    if not isinstance(rows, list):
        print(json.dumps({"verdict": "unknown", "error": "input must be a JSON list"}))
        return 3
    report = build_report(rows, args.token_missing_alert_per_hour)
    print(json.dumps(report, ensure_ascii=False))
    return {"ok": 0, "alert": 2, "unknown": 3}[report["verdict"]]


if __name__ == "__main__":
    raise SystemExit(main())
