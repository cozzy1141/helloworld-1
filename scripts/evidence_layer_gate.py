#!/usr/bin/env python3
"""Evidence-layer gate: block fake PASS on deploy/enable/frames claims.

A claim entry (verdict=PASS) is only corroborated when machine evidence
backs it; self-reports never count:
- deploy: >=2 independent source kinds (registry/probe/db/true_row/
  flag_readback/canary), each with ref+fresh date, all agreeing on the
  claimed head (and image_digest when present). Single source, report/
  transcript-only, stale/future dates, or disagreement = red.
- enable: a claim ticket is mandatory (claim_id/owner/flag matching the
  claim, target, rollback, status claimed|active, fresh date) plus a
  flag_readback source showing the flag on. No claim = red (the zstd
  sat-unenabled-unclaimed failure, inverted: enabled-unclaimed).
- frames: frames>0 backed by a true_row/db source row with frames>0
  and a window. frames=0/missing/estimate-only = red (frames=0 FAIL
  must never read as effective).
Non-PASS verdicts (UNKNOWN/WARN/...) claimed as done are red: UNKNOWN
is not PASS. Duplicate ids / missing owner / unknown kind are red.
Shadow default reports rc0; --enforce rc1 on violations. Missing,
empty or malformed claims file rc2 UNKNOWN (never fake green).
"""
import argparse, json, sys
from datetime import date
from pathlib import Path

MACHINE_KINDS = {"registry", "probe", "db", "true_row", "flag_readback", "canary"}
CLAIM_KINDS = {"deploy", "enable", "frames"}

def parse_date(s):
    try:
        return date.fromisoformat(str(s))
    except Exception:
        return None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--claims", required=True)
    ap.add_argument("--enforce", action="store_true")
    ap.add_argument("--today", default=None)
    ap.add_argument("--max-age-days", type=int, default=7)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    today = parse_date(a.today) if a.today else date.today()

    def emit(status, rc, **kw):
        out = {"status": status, "claims": 0, "corroborated": 0,
               "violations": [], **kw}
        print(json.dumps(out) if a.json else
              f"{status} claims={out['claims']} corroborated={out['corroborated']} "
              f"violations={out['violations']}")
        return rc

    try:
        entries = json.loads(Path(a.claims).expanduser().read_text())["entries"]
        if not isinstance(entries, list) or not entries:
            raise ValueError("empty")
    except Exception as ex:
        return emit("UNKNOWN", 2, violations=[f"claims_unreadable:{ex}"])
    if today is None:
        return emit("UNKNOWN", 2, violations=["today_unparseable"])

    violations, corroborated, seen = [], 0, set()

    def fresh(eid, what, s):
        d = parse_date(s)
        if d is None:
            violations.append(f"{eid}:{what}_date_missing_or_bad:{s}"); return False
        if d > today:
            violations.append(f"{eid}:{what}_date_future:{s}"); return False
        if (today - d).days > a.max_age_days:
            violations.append(f"{eid}:{what}_stale:{s}"); return False
        return True

    for e in entries:
        if not isinstance(e, dict):
            violations.append(f"entry_not_object:{e!r:.60}"); continue
        eid = e.get("id") or "<no-id>"
        before = len(violations)
        if not e.get("id"):
            violations.append(f"{eid}:missing_id")
        elif eid in seen:
            violations.append(f"{eid}:duplicate_id")
        seen.add(eid)
        if not e.get("owner"):
            violations.append(f"{eid}:missing_owner")
        kind = e.get("kind")
        if kind not in CLAIM_KINDS:
            violations.append(f"{eid}:unknown_kind:{kind}"); continue
        if e.get("verdict") != "PASS":
            violations.append(f"{eid}:verdict_not_pass:{e.get('verdict')}")
            continue
        sources = e.get("sources") if isinstance(e.get("sources"), list) else []
        machine = []
        for s in sources:
            if not isinstance(s, dict) or s.get("kind") not in MACHINE_KINDS:
                continue  # report/transcript/estimate never corroborate
            if not s.get("ref"):
                violations.append(f"{eid}:source_missing_ref:{s.get('kind')}"); continue
            if fresh(eid, f"source_{s['kind']}", s.get("date")):
                machine.append(s)

        if kind == "deploy":
            kinds = {s["kind"] for s in machine}
            if len(kinds) < 2:
                violations.append(f"{eid}:deploy_corroboration_lt2:{sorted(kinds)}")
            if not e.get("head"):
                violations.append(f"{eid}:deploy_missing_head")
            for s in machine:
                if s.get("head") != e.get("head"):
                    violations.append(f"{eid}:source_disagree_head:{s['kind']}:{s.get('head')}!={e.get('head')}")
                if e.get("image_digest") and s.get("image_digest") not in (None, e["image_digest"]):
                    violations.append(f"{eid}:source_disagree_digest:{s['kind']}")
            if e.get("image_digest") and not any(s.get("image_digest") == e["image_digest"] for s in machine):
                violations.append(f"{eid}:digest_uncorroborated")
        elif kind == "enable":
            c = e.get("claim")
            if not isinstance(c, dict):
                violations.append(f"{eid}:enable_missing_claim")
            else:
                for f in ("claim_id", "owner", "target", "rollback"):
                    if not c.get(f):
                        violations.append(f"{eid}:claim_missing_{f}")
                if c.get("flag") != e.get("flag") or not e.get("flag"):
                    violations.append(f"{eid}:claim_flag_mismatch:{c.get('flag')}!={e.get('flag')}")
                if c.get("status") not in ("claimed", "active"):
                    violations.append(f"{eid}:claim_status:{c.get('status')}")
                fresh(eid, "claim", c.get("date"))
            rb = [s for s in machine if s["kind"] == "flag_readback"
                  and s.get("flag") == e.get("flag")
                  and str(s.get("value")).lower() in ("on", "true", "1", "enabled")]
            if not rb:
                violations.append(f"{eid}:enable_no_flag_readback_on")
        elif kind == "frames":
            n = e.get("frames")
            if not isinstance(n, int) or isinstance(n, bool) or n <= 0:
                violations.append(f"{eid}:frames_not_positive:{n}")
            rows = [s for s in machine if s["kind"] in ("true_row", "db")
                    and isinstance(s.get("frames"), int) and s["frames"] > 0
                    and s.get("window")]
            if not rows:
                violations.append(f"{eid}:frames_no_true_row_gt0")
            elif isinstance(n, int) and not any(s["frames"] == n for s in rows):
                violations.append(f"{eid}:frames_disagree_true_row:{n}")
        if len(violations) == before:
            corroborated += 1

    status = "GREEN" if not violations else "RED"
    rc = 1 if (violations and a.enforce) else 0
    return emit(status, rc, claims=len(entries), corroborated=corroborated,
                violations=violations)

if __name__ == "__main__":
    sys.exit(main())
