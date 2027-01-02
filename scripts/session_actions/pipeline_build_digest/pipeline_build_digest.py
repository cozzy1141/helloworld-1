"""Minimal pipeline build digest helpers for latest-only build + deploy anchor."""

DIGEST_KEY = "pipeline_build_digest"
HEAD_KEY = "pipeline_build_head"

REGISTERED_BY = "ci_build"
PRUNED_BY = "registry_retention"
RECOVERY = "rebuild_on_missing"


def _head_of(item):
    if isinstance(item, dict):
        return item.get("head_sha")
    return item


def decide_build(event, running, state=None):
    event = event if isinstance(event, dict) else {}
    head_sha = event.get("head_sha")

    state = state if isinstance(state, dict) else {}
    record = state.get(DIGEST_KEY)
    if (
        isinstance(record, dict)
        and record.get("head_sha") == head_sha
        and record.get("digest")
    ):
        return {
            "action": "noop",
            "head_sha": head_sha,
            "digest": record.get("digest"),
        }

    cancel = []
    for item in running or []:
        old_head = _head_of(item)
        if old_head is not None and old_head != head_sha:
            cancel.append(old_head)

    return {
        "action": "build",
        "tag": "latest",
        "cancel": cancel,
        "head_sha": head_sha,
    }


def record_digest(state, head_sha, digest, error=None):
    state = state if isinstance(state, dict) else {}

    if error or not digest:
        reason = error or "missing digest"
        state[DIGEST_KEY] = {
            "head_sha": head_sha,
            "digest": None,
            "error": reason,
        }
        state["pipeline_build_last_error"] = reason
        return {
            "ok": False,
            "deploy": False,
            "head_sha": head_sha,
            "error": reason,
        }

    state[DIGEST_KEY] = {
        "head_sha": head_sha,
        "digest": digest,
        "registered_by": REGISTERED_BY,
        "pruned_by": PRUNED_BY,
        "recovery": RECOVERY,
    }
    state[HEAD_KEY] = head_sha
    state.pop("pipeline_build_last_error", None)
    return {
        "ok": True,
        "deploy": True,
        "head_sha": head_sha,
        "digest": digest,
    }


def check_anchor(state, head_sha):
    state = state if isinstance(state, dict) else {}
    record = state.get(DIGEST_KEY)
    if not isinstance(record, dict) or not record.get("digest"):
        return {
            "ok": False,
            "status": "UNKNOWN",
            "digest": None,
            "head_sha": head_sha,
        }
    if record.get("head_sha") != head_sha:
        return {
            "ok": False,
            "status": "MISMATCH",
            "digest": record.get("digest"),
            "head_sha": head_sha,
        }
    return {
        "ok": True,
        "status": "MATCH",
        "digest": record.get("digest"),
        "head_sha": head_sha,
    }


def render_build_status(state):
    state = state if isinstance(state, dict) else {}
    record = state.get(DIGEST_KEY)
    if isinstance(record, dict) and record.get("digest"):
        return "build 状态: head_sha=%s digest=%s" % (
            record.get("head_sha"),
            record.get("digest"),
        )
    return "暂无 build 记录"
