"""BDD outer keeper helpers for bdd-outer-keeper-20270101."""

import hashlib
import json

BASE_SCENARIO_IDS = ["S1", "S2", "S3", "S4", "S5"]
REQUIRED_BY_KIND = {
    "code": tuple(BASE_SCENARIO_IDS),
    "ui": tuple(BASE_SCENARIO_IDS) + ("S6", "S8"),
    "infra": tuple(BASE_SCENARIO_IDS) + ("S6", "S7"),
    "deploy": tuple(BASE_SCENARIO_IDS) + ("S6", "S7"),
}
LIFECYCLE_QUESTIONS = (
    "来源谁注册/谁移除/移除后呈现什么/恢复路径"
)
PAGE_ASSERTION_SOURCE = "页面断言"


def normalize_scenarios(scenarios):
    """Normalize structured, JSON-string, or 'id kind then;...' scenarios."""
    if not scenarios:
        return []
    if isinstance(scenarios, list):
        return list(scenarios)
    if not isinstance(scenarios, str):
        return []

    text = scenarios.strip()
    if not text:
        return []
    if text.startswith("[") or text.startswith("{"):
        try:
            parsed = json.loads(text)
        except (TypeError, ValueError):
            parsed = None
        if isinstance(parsed, list):
            return list(parsed)

    rows = []
    for segment in text.split(";"):
        parts = segment.strip().split()
        if not parts:
            continue
        row = {"id": parts[0]}
        if len(parts) > 1:
            row["kind"] = parts[1]
        row["then"] = " ".join(parts[2:])
        rows.append(row)
    return rows


def missing_scenario_kinds(change_kind, scenarios):
    """Return required scenario ids missing for the given change_kind."""
    kind = (change_kind or "").strip().lower()
    required = REQUIRED_BY_KIND.get(kind, BASE_SCENARIO_IDS)
    present = {
        row.get("id")
        for row in normalize_scenarios(scenarios)
        if isinstance(row, dict)
    }
    return [scenario_id for scenario_id in required
            if scenario_id not in present]


def _short_hash(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]


def _ops_text(ops_decision):
    if isinstance(ops_decision, str):
        return ops_decision.strip()
    return str(ops_decision)


def lifecycle_rows(rows):
    """Build deterministic lifecycle rows for rows carrying ops_decision."""
    out = []
    seen = set()
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        ops_decision = row.get("ops_decision")
        if not ops_decision:
            continue
        ops_text = _ops_text(ops_decision)
        if not ops_text:
            continue

        row_id = row.get("id")
        lifecycle_id = "lifecycle-{}-{}".format(
            row_id, _short_hash(ops_text)
        )
        if lifecycle_id in seen:
            continue
        seen.add(lifecycle_id)

        lifecycle = dict(row)
        lifecycle["id"] = lifecycle_id
        lifecycle["ops_decision"] = ops_decision
        lifecycle["scenarios"] = [{
            "id": "S7",
            "kind": "lifecycle",
            "then": LIFECYCLE_QUESTIONS,
        }]
        out.append(lifecycle)
    return out


def red_cards(rows):
    """Collect one red card per row whose example_mapping has open questions."""
    cards = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        mapping = row.get("example_mapping")
        if not isinstance(mapping, dict):
            continue
        open_questions = mapping.get("open_questions")
        if not open_questions:
            continue
        if not isinstance(open_questions, list):
            open_questions = [open_questions]
        row_id = row.get("id")
        cards.append({
            "id": row_id,
            "row_id": row_id,
            "red_cards": len(open_questions),
            "open_questions": list(open_questions),
        })
    return cards


def _verdict(verdict):
    return {"verdict": verdict, "source": PAGE_ASSERTION_SOURCE}


def _assertions_hold(text, assertions):
    for assertion in assertions or []:
        if not isinstance(assertion, dict):
            return False
        if "contains" in assertion:
            needle = assertion["contains"]
            if not isinstance(needle, str) or needle not in text:
                return False
        if "not_contains" in assertion:
            needle = assertion["not_contains"]
            if isinstance(needle, str) and needle in text:
                return False
    return True


def judge_page_assertions(page_text, assertions, ancestry_ok):
    """Judge page text assertions; only fully satisfied healthy pages PASS."""
    if not ancestry_ok:
        return _verdict("UNKNOWN")

    text = page_text if isinstance(page_text, str) else str(page_text or "")
    if not _assertions_hold(text, assertions):
        return _verdict("UNKNOWN")
    return _verdict("PASS")
