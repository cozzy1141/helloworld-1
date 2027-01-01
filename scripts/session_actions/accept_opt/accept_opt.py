"""Accept-optimization probe helpers for keeper-accept-opt-20270101."""

PROD_SOURCE = "生产持久面"
DASH_SOURCE = "dash候选"
UNKNOWN_SOURCE = "未知"
BLUE_MARKERS = frozenset({"blue", "蓝"})
ESCALATION_MIN_ATTEMPT = 3
ESCALATION_ROUNDS = 3


def _attempt_value(raw):
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def _is_blue(row):
    return isinstance(row, dict) and (
        row.get("color") in BLUE_MARKERS or row.get("status") in BLUE_MARKERS
    )


def _normalize_keyword(keyword):
    if not isinstance(keyword, str):
        return None
    normalized = keyword.strip()
    return normalized or None


def _merge_keywords(*groups):
    merged = []
    seen = set()
    for group in groups:
        for keyword in group or []:
            normalized = _normalize_keyword(keyword)
            if normalized is not None and normalized not in seen:
                seen.add(normalized)
                merged.append(normalized)
    return merged


def judge_source(hits_prod, hits_dash, ancestry_ok, has_spec=True):
    """Return probe verdict/source without letting dash-only hits PASS."""
    if hits_prod and has_spec and ancestry_ok:
        return {"verdict": "PASS", "source": PROD_SOURCE}
    if hits_dash:
        return {"verdict": "UNKNOWN", "source": DASH_SOURCE}
    return {"verdict": "UNKNOWN", "source": UNKNOWN_SOURCE}


def accept_list(rows):
    """Collect only blue rows; ready rows remain outside."""
    return [row for row in rows if _is_blue(row)]


def escalation_list(rows):
    """Escalate rows after 3 consecutive attempt>=3 rounds without migration."""
    streaks = {}
    escalated = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        key = row.get("progress_key")
        attempt = _attempt_value(row.get("attempt", 0))
        status = row.get("status")

        if attempt is None or attempt < ESCALATION_MIN_ATTEMPT:
            streaks[key] = None
            continue

        streak = streaks.get(key)
        if not streak or streak["status"] != status:
            streak = {"status": status, "count": 0}
            streaks[key] = streak
        streak["count"] += 1
        if streak["count"] >= ESCALATION_ROUNDS:
            escalated.append(row)
    return escalated


def register_probe(row, merge_sha, keywords):
    """Set ancestry and idempotently merge normalized probe keywords."""
    probe = row.get("true_row_probe")
    if not isinstance(probe, dict):
        probe = {}
        row["true_row_probe"] = probe
    probe["ancestry"] = merge_sha
    probe["keywords"] = _merge_keywords(probe.get("keywords"), keywords)
    return row
