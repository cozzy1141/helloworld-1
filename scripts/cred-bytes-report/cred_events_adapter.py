#!/usr/bin/env python3
"""cred_events (true schema) -> cred_bytes_report input adapter (§0:19 wiring).

True columns verified in bridge internal/credevents/schema.go:
  v1: id,event_id,ts,actor,event,entry,kind,capability_id,trace,session_id,
      lane_id,lease_id,backend,repo,ref,op,scope,grant_type,target_ref,
      decision,code,result,reason,detail,metadata_json
  v4: + bytes_in, bytes_out (INTEGER NOT NULL DEFAULT 0)
ts is UnixMilli. Deny is decision='deny' OR result='denied'; the denial
code (e.g. 'token-missing', credbroker.CodeTokenMissing) is in `code`.

Mapping to report shape (op/bytes_out/session_id/repo/ts-seconds/deny_reason):
- missing required column -> SchemaError (never silently fill 0/None)
- bytes_out DEFAULT 0 in table: a 0 may mean "not measured" on old rows;
  coverage therefore is a lower bound, stated in README.
- empty session_id/repo -> None so report counts them unattributed.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import time

REQUIRED = ("ts", "op", "bytes_out", "session_id", "repo", "decision", "code", "result")
EXPORT_COLS = ("event_id", "ts", "event", "repo", "session_id", "lane_id", "op",
               "decision", "code", "result", "reason", "bytes_in", "bytes_out")


class SchemaError(Exception):
    pass


def adapt_rows(rows) -> list:
    out = []
    for i, r in enumerate(rows):
        missing = [c for c in REQUIRED if c not in r]
        if missing:
            raise SchemaError(f"row {i}: missing cred_events columns {missing}")
        denied = r["decision"] == "deny" or r["result"] == "denied"
        out.append({
            "op": r["op"] or "",
            "bytes_out": r["bytes_out"],
            "session_id": r["session_id"] or None,
            "repo": r["repo"] or None,
            "ts": r["ts"] / 1000.0,
            "deny_reason": (r["code"] or "deny") if denied else None,
        })
    return out


def export_rows(db_path: str, hours: float, now_ms: int | None = None) -> list:
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    since_ms = int(now_ms - hours * 3600_000)
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        cols = [r[1] for r in con.execute("PRAGMA table_info(cred_events)")]
        if not cols:
            raise SchemaError(f"cred_events table not found in {db_path}")
        missing = [c for c in EXPORT_COLS if c not in cols]
        if missing:
            raise SchemaError(f"cred_events missing columns {missing} (pre-v4 schema?)")
        q = (f"SELECT {','.join(EXPORT_COLS)} FROM cred_events "
             "WHERE ts >= ? AND ts <= ? ORDER BY ts")
        return [dict(r) for r in con.execute(q, (since_ms, now_ms))]
    finally:
        con.close()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", required=True)
    ap.add_argument("--hours", type=float, default=1)
    args = ap.parse_args(argv)
    try:
        rows = adapt_rows(export_rows(args.db, args.hours))
    except SchemaError as e:
        print(json.dumps({"verdict": "unknown", "error": str(e)}))
        return 3
    print(json.dumps(rows, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
