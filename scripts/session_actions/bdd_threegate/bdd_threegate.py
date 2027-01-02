"""bdd-threegate-keeper-20270102 minimal implementation."""

REQUIRED_KINDS = {
    "happy",
    "boundary",
    "error",
    "wiring",
    "regression",
    "behavior",
    "lifecycle",
    "presentation",
}


def _is_exempt(row, today):
    until = row.get("bdd_exempt_until")
    if not until or not today:
        return False
    return today <= until


def _entry_codes(row):
    codes = []
    if not row.get("scenario_ref"):
        codes.append("R13")
    author = row.get("scenario_author")
    owner = row.get("owner")
    if not author or author == owner:
        codes.append("R13")
    kinds = set(row.get("kinds") or [])
    if not REQUIRED_KINDS.issubset(kinds):
        codes.append("R13")
    mapping = row.get("example_mapping") or {}
    if mapping.get("open_questions"):
        codes.append("R13")
    return codes


def _binding_scenario(binding):
    return (
        binding.get("scenario_id")
        or binding.get("scenario")
        or binding.get("id")
    )


def _binding_passed(bindings, scenario):
    for binding in bindings:
        if (
            _binding_scenario(binding) == scenario
            and binding.get("status") == "pass"
        ):
            return True
    return False


def gate(row, transition, today=None):
    if _is_exempt(row, today):
        return {"ok": True, "codes": [], "exempt": True}

    if transition == "ready->red":
        codes = _entry_codes(row)
        return {"ok": not codes, "codes": codes}

    if transition == "red->green":
        return {"ok": True, "codes": []}

    if transition == "green->blue":
        codes = []
        bound = row.get("trace_bound", 0) or 0
        total = row.get("trace_total", 0) or 0
        if total <= 0 or bound <= 0 or bound < total:
            codes.append("R15")
        if (row.get("diff_pct", 0) or 0) < 80:
            codes.append("R13")
        return {"ok": not codes, "codes": codes}

    if transition == "blue->done":
        bindings = row.get("bindings") or []
        codes = []
        for scenario in ("S6", "S8"):
            if not _binding_passed(bindings, scenario):
                codes.append("R15")
        return {"ok": not codes, "codes": codes}

    return {"ok": False, "codes": ["R13"]}


def anchor_regress(row, envelope_then_hash):
    color = row.get("color")
    if color in ("green", "blue"):
        return row.get("then_hash") != envelope_then_hash
    return False


def effective_bound(bindings):
    points = {
        (b.get("file"), b.get("line"), b.get("name"))
        for b in (bindings or [])
    }
    return len(points)
