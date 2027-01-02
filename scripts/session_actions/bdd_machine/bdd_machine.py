"""BDD machine keeper helpers: canonical Then hash, three-number gate,
legacy exemption migration, and package pointer rendering.
"""
import datetime
import hashlib
import json

EXEMPT_UNTIL = "2027-01-05"
_EXEMPT_STATES = {"blue", "red", "ready", "蓝", "红"}


def compute_then_hash(scenarios):
    normalized = [
        {
            "id": item.get("id"),
            "kind": item.get("kind"),
            "then": (item.get("then") or "").strip(),
        }
        for item in (scenarios or [])
    ]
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


def _int_or_none(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _count(bdd):
    return _int_or_none(bdd.get("scenario_count")) or 0


def _trace_ok(bdd):
    bound = _int_or_none(bdd.get("trace_bound"))
    total = _int_or_none(bdd.get("trace_total"))
    return bound is not None and total is not None and bound >= total


def _author_ok(row):
    author = row.get("scenario_author")
    return bool(author) and author != row.get("owner")


def _hash_ok(row):
    expected = row.get("then_hash")
    scenarios = row.get("scenarios")
    if not expected or not isinstance(scenarios, list):
        return False
    return compute_then_hash(scenarios) == expected


def _gate_codes(row):
    bdd = row.get("bdd") or {}
    codes = []
    if _count(bdd) <= 0:
        codes.append("R13")
    if not _trace_ok(bdd):
        codes.append("R13")
    if not _author_ok(row):
        codes.append("R13")
    if not _hash_ok(row):
        codes.append("R11")
    return sorted(set(codes))


def _is_legacy_exempt(row, today):
    until = row.get("bdd_exempt_until")
    return bool(until) and today <= str(until)


def bdd_gate(row, today=None):
    today = _today_iso(today)
    if not row.get("scenario_ref"):
        if _is_legacy_exempt(row, today):
            return {"ok": True, "codes": [], "exempt": True}
        return {"ok": False, "codes": ["R13"]}

    codes = _gate_codes(row)
    return {"ok": not codes, "codes": codes}


def _row_states(row):
    return {
        str(row.get(k, "")).strip().lower()
        for k in ("status", "color", "phase")
        if row.get(k) is not None
    }


def migrate_exempt(rows, today=None):
    migrated = []
    for row in rows or []:
        if not (_row_states(row) & _EXEMPT_STATES):
            continue
        if row.get("scenario_ref") or row.get("bdd_no_exempt") is True:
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
