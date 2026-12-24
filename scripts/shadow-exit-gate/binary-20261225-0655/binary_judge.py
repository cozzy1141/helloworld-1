#!/usr/bin/env python3
"""Shadow-exit binary judge for instabox / routing / dash-db (2026-12-25 18:00).

Input (stdin JSON or judge(evidence)):
  {"instabox": {...}, "routing": {...}, "dash_db": {...}, "now": iso8601?}
Per item: all required fields present and passing -> PASS; any explicit
negative/wrong value -> FAIL; missing/null fields -> UNKNOWN (never PASS).
At/after the 18:00 deadline, UNKNOWN becomes FAIL (binary, no third state).
rc: all PASS=0, any FAIL=1, else UNKNOWN=3.
"""
import json
import sys
from datetime import datetime

DEADLINE = "2026-12-25T18:00:00+08:00"
PLAINTEXT_KEYS = {"api_key", "key", "token", "password", "secret", "private_key"}

# field -> predicate(value) -> True pass / False explicit fail
RULES = {
    "instabox": {
        "shadow_deployed": lambda v: v is True,
        "provider_merged": lambda v: v is True,
        "cred_ref": lambda v: v == "cred://cloud/instabox",
        "cred_probe_status": lambda v: v == 200,
        "session_registered": lambda v: v is True,
        "clone_push_ok": lambda v: v is True,
        "decision_log_row": lambda v: v is True,
    },
    "routing": {
        "sched_dynamic_pools": lambda v: isinstance(v, list) and v == ["colab"],
        "dyn_applied_row": lambda v: v is True,
        "route_decision_row": lambda v: v is True,
        "single_pool_only": lambda v: v is True,
    },
    "dash_db": {
        "applied": lambda v: v is True,
        "diff_converged": lambda v: v is True,
        "per_pool_reconciled": lambda v: v is True,
        "transcripts_status": lambda v: v == "ok",
        "transcripts_live": lambda v: isinstance(v, (int, float)) and v > 0,
        "colab_cred_db_row": lambda v: v is True,
    },
}


def _judge_item(name, ev):
    if not isinstance(ev, dict):
        ev = {}
    if PLAINTEXT_KEYS & set(ev):
        return {"verdict": "FAIL", "missing": [],
                "failed": ["plaintext_credential_field"]}
    missing, failed = [], []
    for field, pred in RULES[name].items():
        if field not in ev or ev[field] is None:
            missing.append(field)
        elif not pred(ev[field]):
            failed.append(field)
    verdict = "FAIL" if failed else ("UNKNOWN" if missing else "PASS")
    return {"verdict": verdict, "missing": missing, "failed": failed}


def judge(evidence, now=None):
    if not isinstance(evidence, dict):
        evidence = {}
    now = now or evidence.get("now")
    items = {name: _judge_item(name, evidence.get(name)) for name in RULES}
    if now and now >= DEADLINE:
        for item in items.values():
            if item["verdict"] == "UNKNOWN":
                item["verdict"] = "FAIL"
                item["failed"] = item["failed"] + ["deadline_1800_no_binary_evidence"]
    verdicts = [i["verdict"] for i in items.values()]
    rc = 1 if "FAIL" in verdicts else (3 if "UNKNOWN" in verdicts else 0)
    return {"items": items, "rc": rc,
            "overall": "FAIL" if rc == 1 else ("UNKNOWN" if rc == 3 else "PASS")}


def main():
    try:
        evidence = json.load(sys.stdin)
    except Exception:
        evidence = {}
    result = judge(evidence)
    print(json.dumps(result, ensure_ascii=False))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main())
