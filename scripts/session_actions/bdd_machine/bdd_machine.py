"""BDD machine keeper helpers: canonical Then hash, three-number gate,
legacy exemption migration, and package pointer rendering.
"""
import datetime
import hashlib
import json

EXEMPT_UNTIL = "2027-01-05"
_EXEMPT_STATES = {"blue", "red", "ready", "蓝", "红"}


def compute_then_hash(scenarios):
    normalized = []
    for item in scenarios or []:
        normalized.append({
            "id": item.get("id"),
            "kind": item.get("kind"),
            "then": (item.get("then") or "").strip(),
        })
    raw = json.dumps(
        normalized,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _today_iso(today=None):
    if today is None:
        return datetime.date.today().isoformat()
    return str(today)


def bdd_gate(row, today=None):
    today = _today_iso(today)
    scenario_ref = row.get("scenario_ref")

    if not scenario_ref:
        until = row.get("bdd_exempt_until")
        if until and today <= str(until):
            return {"ok": True, "codes": [], "exempt": True}
        return {"ok": False, "codes": ["R13"]}

    codes = []
    bdd = row.get("bdd") or {}
    if "scenario_count" in bdd:
        try:
            count = int(bdd.get("scenario_count"))
        except (TypeError, ValueError):
            count = 0
    else:
        count = 0
    if count <= 0:
        codes.append("R13")

    bound = bdd.get("trace_bound")
    total = bdd.get("trace_total")
    if bound is None or total is None:
        codes.append("R13")
    else:
        try:
            if int(bound) < int(total):
                codes.append("R13")
        except (TypeError, ValueError):
            codes.append("R13")

    author = row.get("scenario_author")
    owner = row.get("owner")
    if not author or author == owner:
        codes.append("R13")

    expected_hash = row.get("then_hash")
    scenarios = row.get("scenarios")
    if not expected_hash or not isinstance(scenarios, list):
        codes.append("R11")
    elif compute_then_hash(scenarios) != expected_hash:
        codes.append("R11")

    if codes:
        return {"ok": False, "codes": sorted(set(codes))}
    return {"ok": True, "codes": []}


def migrate_exempt(rows, today=None):
    migrated = []
    for row in rows or []:
        states = {
            str(row.get(k, "")).strip().lower()
            for k in ("status", "color", "phase")
            if row.get(k) is not None
        }
        if not (states & _EXEMPT_STATES):
            continue
        if row.get("scenario_ref"):
            continue
        if row.get("bdd_no_exempt") is True:
            continue
        row["bdd_exempt_until"] = EXEMPT_UNTIL
        migrated.append(row.get("id"))
    return migrated


def pkg_pointer(row):
    bdd = row.get("bdd") or {}
    scenario_ref = row.get("scenario_ref") or ""
    then_hash = row.get("then_hash") or bdd.get("then_hash") or ""
    count = row.get("scenario_count")
    if count is None:
        count = bdd.get("scenario_count")
    return (
        f"scenario_ref={scenario_ref} "
        f"then_hash={str(then_hash)[:8]} "
        f"scenario_count={count}"
    )
