"""In-memory CI ingest contract for db-hub-ci-ingest.

Store is an in-memory stand-in with the same shape to be adapted to
data-api append/query in production without changing the frozen tests.
"""

EVIDENCE_OK = "ci_ingest_ok"
BACKPRESSURE_ERROR = "data_backpressure_429"
REQUIRED_ENVELOPE_FIELDS = ("row_id", "run_id", "head_sha", "then_hash")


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


def ingest(store, run, trace, envelope):
    """Validate then atomically write ci_runs + trace blob + envelope."""
    run = run or {}
    trace = trace or {}
    envelope = envelope or {}

    for field in REQUIRED_ENVELOPE_FIELDS:
        if field not in envelope or envelope.get(field) in (None, ""):
            return _rejected("missing_field:" + field)

    if run.get("head_sha") != envelope.get("head_sha"):
        return _rejected("anchor_mismatch")
    if run.get("then_hash") != envelope.get("then_hash"):
        return _rejected("anchor_mismatch")
    if run.get("run_id") != envelope.get("run_id"):
        return _rejected("anchor_mismatch")
    if run.get("row_id") != envelope.get("row_id"):
        return _rejected("anchor_mismatch")

    if trace.get("checksum_ok") is not True:
        return _rejected("trace_checksum_mismatch")

    blob_bytes = trace.get("bytes", 0)
    if store.max_blob_bytes is not None and blob_bytes > store.max_blob_bytes:
        return _rejected(BACKPRESSURE_ERROR, http=429)

    run_id = run.get("run_id")
    if run_id in store.ci_runs:
        return {
            "status": "duplicate",
            "run_id": run_id,
            "evidence": EVIDENCE_OK,
        }

    # All checks passed: write all three pieces together, then evidence.
    store.ci_runs[run_id] = dict(run)
    store.blobs[trace.get("sha256")] = dict(trace)
    store.envelopes[envelope.get("row_id")] = dict(envelope)
    store.evidence_events.append(EVIDENCE_OK)
    return {
        "status": "ok",
        "evidence": EVIDENCE_OK,
        "run_id": run_id,
    }


def poll(store, cursor=0, wait_s=0):
    """Read new runs after cursor; empty batch leaves cursor unchanged."""
    rows = []
    new_cursor = cursor
    for run_id in sorted(store.ci_runs):
        if run_id > cursor:
            row = dict(store.ci_runs[run_id])
            row.setdefault("run_id", run_id)
            rows.append(row)
            if run_id > new_cursor:
                new_cursor = run_id
    return rows, new_cursor


def exit_gate(store, row_id, then_hash=None):
    """Exit gate reads table truth; missing/mismatched anchor is unverified."""
    envelope = store.envelopes.get(row_id)
    if envelope is None:
        return {
            "verdict": "unverified",
            "source": "table",
            "reason": "missing_envelope",
        }
    if then_hash is not None and envelope.get("then_hash") != then_hash:
        return {
            "verdict": "unverified",
            "source": "table",
            "reason": "then_hash_mismatch",
        }
    return {"verdict": "deliverable", "source": "table"}


def reconcile(file_env, table_env):
    """Table wins when present; old file envelope flow is fallback."""
    if table_env is not None:
        return {
            "verdict": table_env.get("verdict", "unverified"),
            "source": "table",
        }
    return {
        "verdict": (file_env or {}).get("verdict", "unverified"),
        "source": "file",
    }


def run_row_view(row):
    """Dash run row view: verdict badge + trace link."""
    row = row or {}
    verdict = str(row.get("verdict", "")).lower()
    sha = str(row.get("trace_sha256", ""))
    return {
        "run_id": row.get("run_id"),
        "badge": verdict,
        "trace_link": "/trace/" + sha,
    }


def empty_state(error=None):
    """Neutral empty state; only real ingest failure is error tone."""
    if error:
        message = "CI 入库故障: " + str(error)
        return {"message": message, "text": message, "tone": "error"}
    message = "暂无 CI 入库记录"
    return {"message": message, "text": message, "tone": "neutral"}


def source_lifecycle(action):
    """Lifecycle answers: register, keeper remove, history keep, cursor resume."""
    lifecycle = {
        "action": action,
        "registered_by": "启动登记 dispatcher/ci_probe",
        "removed_by": "keeper 停用 ci_probe",
        "after_removal": "历史 ci_runs 保留，dash 显示中性空态",
        "recovery": "重新登记后按 cursor 续拉增量补入库",
    }
    return lifecycle
