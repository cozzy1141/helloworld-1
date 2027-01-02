"""In-memory CI ingest contract for db-hub-ci-ingest.

Store is an in-memory stand-in with the same shape to be adapted to
data-api append/query in production without changing the frozen tests.
Blue phase: validation/presentation rules are table-driven.
"""

EVIDENCE_OK = "ci_ingest_ok"
BACKPRESSURE_ERROR = "data_backpressure_429"
REQUIRED_ENVELOPE_FIELDS = ("row_id", "run_id", "head_sha", "then_hash")
ANCHOR_FIELDS = ("head_sha", "then_hash", "run_id", "row_id")

# Table-driven lifecycle answers (S7 four questions).
LIFECYCLE = {
    "registered_by": "启动登记 dispatcher/ci_probe",
    "removed_by": "keeper 停用 ci_probe",
    "after_removal": "历史 ci_runs 保留，dash 显示中性空态",
    "recovery": "重新登记后按 cursor 续拉增量补入库",
}

# Table-driven presentation states (S8: expected-empty neutral, fault red).
EMPTY_STATES = {
    None: ("neutral", "暂无 CI 入库记录"),
    "error": ("error", "CI 入库故障: {error}"),
}


class CiIngestStore:
    """In-memory transactional tables: ci_runs, blobs, envelopes, evidence."""

    def __init__(self, max_blob_bytes=None):
        self.max_blob_bytes = max_blob_bytes
        self.ci_runs = {}
        self.blobs = {}
        self.envelopes = {}
        self.evidence_events = []


def _rejected(error, http=None):
    out = {"status": "rejected", "error": error}
    if http is not None:
        out["http"] = http
    return out


def _validate(store, run, trace, envelope):
    """Return a rejection dict, or None when ingest may proceed.

    Checks run in table order; the first failure wins and nothing is
    written, so every rejection is rollback-free by construction.
    """
    checks = (
        # S3: required envelope fields, typed missing_field:<field>.
        lambda: next(
            (_rejected("missing_field:" + f)
             for f in REQUIRED_ENVELOPE_FIELDS
             if envelope.get(f) in (None, "")),
            None),
        # S3: run/envelope anchors must agree field by field.
        lambda: (_rejected("anchor_mismatch")
                 if any(run.get(f) != envelope.get(f)
                        for f in ANCHOR_FIELDS) else None),
        # S3: trace checksum must be explicitly ok.
        lambda: (_rejected("trace_checksum_mismatch")
                 if trace.get("checksum_ok") is not True else None),
        # S2: oversized blob is backpressure, not a partial write.
        lambda: (_rejected(BACKPRESSURE_ERROR, http=429)
                 if store.max_blob_bytes is not None
                 and trace.get("bytes", 0) > store.max_blob_bytes
                 else None),
    )
    for check in checks:
        rejection = check()
        if rejection is not None:
            return rejection
    return None


def ingest(store, run, trace, envelope):
    """Validate then atomically write ci_runs + trace blob + envelope."""
    run, trace, envelope = run or {}, trace or {}, envelope or {}
    rejection = _validate(store, run, trace, envelope)
    if rejection is not None:
        return rejection
    run_id = run.get("run_id")
    if run_id in store.ci_runs:  # S2: duplicate ingest is idempotent.
        return {"status": "duplicate", "run_id": run_id,
                "evidence": EVIDENCE_OK}
    # All checks passed: write all three pieces together, then evidence.
    store.ci_runs[run_id] = dict(run)
    store.blobs[trace.get("sha256")] = dict(trace)
    store.envelopes[envelope.get("row_id")] = dict(envelope)
    store.evidence_events.append(EVIDENCE_OK)
    return {"status": "ok", "evidence": EVIDENCE_OK, "run_id": run_id}


def poll(store, cursor=0, wait_s=0):
    """Read new runs after cursor; empty batch leaves cursor unchanged."""
    rows = [dict(store.ci_runs[run_id], run_id=run_id)
            for run_id in sorted(store.ci_runs) if run_id > cursor]
    return rows, max([cursor] + [row["run_id"] for row in rows])


def exit_gate(store, row_id, then_hash=None):
    """Exit gate reads table truth; missing/mismatched anchor is unverified."""
    envelope = store.envelopes.get(row_id)
    reasons = (
        ("missing_envelope", envelope is None),
        ("then_hash_mismatch",
         envelope is not None and then_hash is not None
         and envelope.get("then_hash") != then_hash),
    )
    for reason, hit in reasons:
        if hit:
            return {"verdict": "unverified", "source": "table",
                    "reason": reason}
    return {"verdict": "deliverable", "source": "table"}


def reconcile(file_env, table_env):
    """Table wins when present; old file envelope flow is fallback."""
    source, env = ("table", table_env) if table_env is not None \
        else ("file", file_env or {})
    return {"verdict": env.get("verdict", "unverified"), "source": source}


def run_row_view(row):
    """Dash run row view: verdict badge + trace link."""
    row = row or {}
    return {
        "run_id": row.get("run_id"),
        "badge": str(row.get("verdict", "")).lower(),
        "trace_link": "/trace/" + str(row.get("trace_sha256", "")),
    }


def empty_state(error=None):
    """Neutral empty state; only real ingest failure is error tone."""
    tone, template = EMPTY_STATES["error" if error else None]
    message = template.format(error=error)
    return {"message": message, "text": message, "tone": tone}


def source_lifecycle(action):
    """Lifecycle answers: register, keeper remove, history keep, cursor resume."""
    return {"action": action, **LIFECYCLE}
