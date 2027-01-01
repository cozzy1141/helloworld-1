"""Minimal implementation for keeper-accept-opt-20270101 green phase."""


def judge_source(hits_prod, hits_dash, ancestry_ok, has_spec=True):
    """Return probe verdict/source without letting dash-only hits PASS."""
    prod_hit = bool(hits_prod) and bool(has_spec) and bool(ancestry_ok)
    if prod_hit:
        return {"verdict": "PASS", "source": "生产持久面"}
    if hits_dash:
        return {"verdict": "UNKNOWN", "source": "dash候选"}
    return {"verdict": "UNKNOWN", "source": "未知"}


def _is_blue(row):
    if not isinstance(row, dict):
        return False
    blue_values = {"blue", "蓝"}
    return row.get("color") in blue_values or row.get("status") in blue_values


def accept_list(rows):
    """Collect only blue rows; ready rows remain outside."""
    return [row for row in rows if _is_blue(row)]


def escalation_list(rows):
    """Escalate last row after 3 consecutive attempt>=3 rounds without migration."""
    streaks = {}
    escalated = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        key = row.get("progress_key")
        attempt = row.get("attempt", 0)
        status = row.get("status")
        try:
            attempt_ok = int(attempt) >= 3
        except (TypeError, ValueError):
            attempt_ok = False

        prev = streaks.get(key)
        if not attempt_ok:
            streaks[key] = None
            continue
        if prev and prev["status"] == status:
            prev["count"] += 1
        else:
            prev = {"status": status, "count": 1}
        streaks[key] = prev
        if prev["count"] >= 3:
            escalated.append(row)
    return escalated


def register_probe(row, merge_sha, keywords):
    """Set ancestry and idempotently merge normalized probe keywords."""
    probe = row.get("true_row_probe")
    if not isinstance(probe, dict):
        probe = {}
        row["true_row_probe"] = probe
    probe["ancestry"] = merge_sha

    merged = []
    for kw in list(probe.get("keywords") or []) + list(keywords or []):
        if not isinstance(kw, str):
            continue
        norm = kw.strip()
        if norm and norm not in merged:
            merged.append(norm)
    probe["keywords"] = merged
    return row
