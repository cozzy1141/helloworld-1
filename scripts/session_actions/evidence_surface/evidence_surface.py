"""Evidence surface helpers.

Mechanical evidence judgement for DB-backed evidence, candidate symbols,
keyword specificity, snapshot source selection and ancestry targets.
"""

GENERIC_KEYWORDS = frozenset(
    {
        "applied",
        "status",
        "state",
        "ready",
        "true",
        "false",
        "ok",
        "none",
        "null",
        "yes",
        "no",
        "error",
        "failed",
        "done",
        "pass",
        "success",
        "active",
        "enabled",
        "disabled",
        "id",
        "type",
        "value",
        "data",
        "result",
        "count",
        "total",
        "name",
        "key",
        "test",
    }
)

HOMEWORLD_REPO = "cozzy1141/helloworld-1"
BRIDGE_REPO = "stickland1101/bridge"

COMPONENT_REPO = {
    "dash": HOMEWORLD_REPO,
    "broker": HOMEWORLD_REPO,
    "relay": BRIDGE_REPO,
    "mcp": BRIDGE_REPO,
}

PROD_PREFIXES = frozenset({"db", "audit"})
SYMBOL_PREFIX = "sym"

PASS_SOURCE = "生产持久面"
UNKNOWN_SUCCESSOR = "补 DB 证据面"


def _specific_token(token):
    token = str(token or "").lower()
    if token in GENERIC_KEYWORDS:
        return False
    return len(token) >= 8


def _collect_hits(hits, ancestry):
    hits_prod = []
    hits_sym = []
    ancestry_ok = ancestry == "ok"

    for key in hits or {}:
        raw = str(key)
        prefix, sep, token = raw.partition(":")
        if not sep:
            continue
        if prefix in PROD_PREFIXES:
            if ancestry_ok and _specific_token(token):
                hits_prod.append(raw)
        elif prefix == SYMBOL_PREFIX:
            hits_sym.append(raw)
        # kw hits are candidates only; never production evidence.

    return hits_prod, hits_sym


def judge_evidence(hits, ancestry="ok"):
    hits_prod, hits_sym = _collect_hits(hits, ancestry)

    if hits_prod:
        return {
            "verdict": "PASS",
            "hits_prod": hits_prod,
            "hits_sym": hits_sym,
            "source": PASS_SOURCE,
            "successor": "无",
        }

    return {
        "verdict": "UNKNOWN",
        "hits_prod": [],
        "hits_sym": hits_sym,
        "source": "",
        "successor": UNKNOWN_SUCCESSOR,
    }


def keyword_specific(keyword, row_id="", corpus=None):
    kw = str(keyword or "")
    if not _specific_token(kw):
        return False

    corpus = corpus or []
    occurrences = sum(1 for item in corpus if kw in str(item))
    if occurrences > 1:
        return False

    rid = str(row_id or "")
    related_to_row = bool(rid) and kw in rid
    if not related_to_row and rid:
        parts = [p for p in rid.replace("_", "-").split("-") if p]
        related_to_row = any(len(p) >= 4 and p in kw for p in parts)

    return "_" in kw or related_to_row


def snapshot_pick(db_row=None, api_row=None):
    if db_row is not None:
        return ("db", db_row)
    return ("api", api_row)


def ancestry_target(component):
    comp = str(component or "").lower()
    try:
        return COMPONENT_REPO[comp]
    except KeyError:
        raise ValueError("unknown component: %s" % component)
