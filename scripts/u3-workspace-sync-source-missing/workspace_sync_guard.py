"""Reference guard for workspace_sync source_missing (PLAN S3.2, colab-lab).

Spec (from #44 / lane 6032 @3c48de8 settlement notes):
- source-missing class (missing checkout / repo_empty / missing .git) is explicit
  no_data, not error; entering no_data clears any stale transient error.
- Long backoff: next check >=1800s while source stays missing; repeat failures in
  the window are log-suppressed with a counter (still observable via status()).
- Per-repo isolation; transient errors keep plain error semantics + fast retry.
- Recovery (success) clears backoff/suppression. State round-trips via
  to_dict/from_dict so suppression survives container redeploy (persist to state dir).
Port: wire classify()+SyncGuard into colab-lab workspace_sync retry loop; persist
to_dict() beside lease state; log line only when record_failure returns non-None.
"""
_MARKERS = ("workspace source missing", "source_missing", "repo_empty", "missing .git")
BACKOFF_S = 1800

def classify(e):
    msg = str(e).lower()
    return "source_missing" if any(m in msg for m in _MARKERS) else "transient"

class SyncGuard:
    def __init__(self):
        self._s = {}
    def record_failure(self, repo, e, now):
        kind = classify(e)
        prev = self._s.get(repo, {})
        if kind == "source_missing":
            suppressed = prev.get("suppressed", 0) + (1 if prev.get("state") == "no_data" else 0)
            first = prev.get("state") != "no_data"
            self._s[repo] = {"state": "no_data", "error": None, "reason": "source_missing",
                             "next_check_s": BACKOFF_S, "suppressed": suppressed,
                             "since": prev.get("since", now)}
            if first:
                return f"workspace_sync_skipped repo={repo} reason=source_missing state=no_data next_check_s={BACKOFF_S}"
            return None
        self._s[repo] = {"state": "error", "error": str(e), "reason": "transient",
                         "next_check_s": 60, "suppressed": 0, "since": now}
        return f"workspace_sync_failed repo={repo} error={e}"
    def record_success(self, repo, now):
        self._s[repo] = {"state": "ok", "error": None, "reason": None,
                         "next_check_s": 0, "suppressed": 0, "since": now}
    def status(self, repo):
        return dict(self._s.get(repo, {"state": "unknown", "error": None, "reason": None,
                                        "next_check_s": 0, "suppressed": 0}))
    def to_dict(self):
        return {k: dict(v) for k, v in self._s.items()}
    @classmethod
    def from_dict(cls, d):
        g = cls(); g._s = {k: dict(v) for k, v in (d or {}).items()}; return g
