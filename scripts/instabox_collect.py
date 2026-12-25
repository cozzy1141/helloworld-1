#!/usr/bin/env python3
"""U3 InstaBox binary evidence collector.

Assembles judge input (u3-instabox-judge) from per-criterion source
JSON fragments. Missing/garbage source -> UNKNOWN (never 0/PASS).
Plaintext credential fields anywhere -> reject (ValueError / rc2).
Annotates evaluated_at + 2026-12-25T18:00+08:00 deadline state.
Usage: instabox_collect.py [--source criterion=path ...] [--now ISO]
Exit: 0 ok, 2 input error.
"""
import argparse, json, sys
from datetime import datetime, timezone

DEADLINE = "2026-12-25T18:00:00+08:00"
CRITERIA = ["shadow_deployed", "provider_merged", "cred_probe",
            "session_registered", "session_clone_push", "decision_log"]
PLAINTEXT = {"key", "api_key", "apikey", "token", "secret", "password", "credential"}

def _plaintext(obj, path=""):
    hits = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in PLAINTEXT and v:
                hits.append(f"{path}.{k}" if path else str(k))
            hits += _plaintext(v, f"{path}.{k}" if path else str(k))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            hits += _plaintext(v, f"{path}[{i}]")
    return hits

def collect(sources, now=None):
    evaluated = now or datetime.now(timezone.utc).astimezone().isoformat()
    criteria, provenance = {}, {}
    for name in CRITERIA:
        path = sources.get(name)
        entry = None
        if path:
            try:
                with open(path) as f:
                    entry = json.load(f)
            except (OSError, ValueError):
                entry = None
        if not isinstance(entry, dict):
            criteria[name] = {"status": "UNKNOWN",
                              "evidence": f"source missing/unreadable: {path or 'not provided'}"}
            provenance[name] = path
            continue
        hits = _plaintext(entry)
        if hits:
            raise ValueError(f"plaintext credential field in {name}: {hits[0]}")
        status = str(entry.get("status") or "").strip().upper()
        if status not in ("PASS", "FAIL", "UNKNOWN"):
            entry = dict(entry, status="UNKNOWN",
                         evidence=f"garbage status {status or 'MISSING'} from {path}")
        criteria[name] = entry
        provenance[name] = path
    past = datetime.fromisoformat(evaluated) >= datetime.fromisoformat(DEADLINE)
    return {"criteria": criteria, "evaluated_at": evaluated,
            "_collector": {"deadline": DEADLINE, "past_deadline": past,
                           "sources": provenance}}

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", action="append", default=[])
    ap.add_argument("--now")
    a = ap.parse_args(argv)
    sources = {}
    for s in a.source:
        if "=" not in s:
            print(f"bad --source {s}", file=sys.stderr); return 2
        k, v = s.split("=", 1); sources[k] = v
    try:
        out = collect(sources, now=a.now)
    except ValueError as e:
        print(str(e), file=sys.stderr); return 2
    print(json.dumps(out, ensure_ascii=False, indent=1, sort_keys=True))
    return 0

if __name__ == "__main__":
    sys.exit(main())
