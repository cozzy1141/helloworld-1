"""bdd-threegate-keeper-20270102 minimal implementation."""

REQUIRED_KINDS = frozenset({
    "happy",
    "boundary",
    "error",
    "wiring",
    "regression",
    "behavior",
    "lifecycle",
    "presentation",
})
DONE_REQUIRED_SCENARIOS = ("S6", "S8")
REGRESSABLE_COLORS = frozenset({"green", "blue"})
MIN_DIFF_PCT = 80
CODE_ENTRY = "R13"
CODE_TRACE = "R15"


def _is_exempt(row, today):
    until = row.get("bdd_exempt_until")
    return bool(until and today and today <= until)


def _entry_codes(row):
    author = row.get("scenario_author")
    checks = (
        not row.get("scenario_ref"),
        not author or author == row.get("owner"),
        not REQUIRED_KINDS.issubset(set(row.get("kinds") or ())),
        bool((row.get("example_mapping") or {}).get("open_questions")),
    )
    return [CODE_ENTRY for failed in checks if failed]


def _exit_codes(row):
    bound = row.get("trace_bound", 0) or 0
    total = row.get("trace_total", 0) or 0
    codes = []
    if total <= 0 or bound < total:
        codes.append(CODE_TRACE)
    if (row.get("diff_pct", 0) or 0) < MIN_DIFF_PCT:
        codes.append(CODE_ENTRY)
    return codes


def _binding_scenario(binding):
    return binding.get("scenario_id") or binding.get("scenario") or binding.get("id")


def _binding_passed(bindings, scenario):
    return any(
        _binding_scenario(binding) == scenario
        and binding.get("status") == "pass"
        for binding in bindings
    )


def _done_codes(row):
    bindings = row.get("bindings") or []
    return [
        CODE_TRACE
        for scenario in DONE_REQUIRED_SCENARIOS
        if not _binding_passed(bindings, scenario)
    ]


def gate(row, transition, today=None):
    if _is_exempt(row, today):
        return {"ok": True, "codes": [], "exempt": True}

    if transition == "ready->red":
        codes = _entry_codes(row)
    elif transition == "red->green":
        codes = []
    elif transition == "green->blue":
        codes = _exit_codes(row)
    elif transition == "blue->done":
        codes = _done_codes(row)
    else:
        return {"ok": False, "codes": [CODE_ENTRY]}
    return {"ok": not codes, "codes": codes}


def anchor_regress(row, envelope_then_hash):
    return (
        row.get("color") in REGRESSABLE_COLORS
        and row.get("then_hash") != envelope_then_hash
    )


def effective_bound(bindings):
    return len({
        (binding.get("file"), binding.get("line"), binding.get("name"))
        for binding in (bindings or [])
    })
