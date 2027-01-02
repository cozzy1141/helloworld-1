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


def _specific_token(token):
    token = str(token or "").lower()
    if token in GENERIC_KEYWORDS:
        return False
    if len(token) < 8:
        return False
    return True


def judge_evidence(hits, ancestry="ok"):
    hits = hits or {}
    hits_prod = []
    hits_sym = []
    successor = "补 DB 证据面"

    for key in hits:
        raw = str(key)
        prefix, sep, token = raw.partition(":")
        if not sep:
            continue
        if prefix in ("db", "audit"):
            if ancestry == "ok" and _specific_token(token):
                hits_prod.append(raw)
        elif prefix == "sym":
            hits_sym.append(raw)
        elif prefix == "kw":
            # Keyword hits are candidates only; never production evidence.
            continue

    if hits_prod and ancestry == "ok":
        return {
            "verdict": "PASS",
            "hits_prod": hits_prod,
            "hits_sym": hits_sym,
            "source": "生产持久面",
            "successor": "无",
        }

    return {
        "verdict": "UNKNOWN",
        "hits_prod": [],
        "hits_sym": hits_sym,
        "source": "",
        "successor": successor,
    }


def keyword_specific(keyword, row_id="", corpus=None):
    kw = str(keyword or "")
    if not kw:
        return False
    if kw.lower() in GENERIC_KEYWORDS:
        return False
    if len(kw) < 8:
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

    if "_" in kw or related_to_row:
        return True
    return False


def snapshot_pick(db_row=None, api_row=None):
    if db_row is not None:
        return ("db", db_row)
    return ("api", api_row)


def ancestry_target(component):
    comp = str(component or "").lower()
    if comp in ("dash", "broker"):
        return HOMEWORLD_REPO
    if comp in ("relay", "mcp"):
        return BRIDGE_REPO
    raise ValueError("unknown component: %s" % component)
