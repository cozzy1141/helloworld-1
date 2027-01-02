"""Minimal db-hub-p3 blobs implementation (blue refactor)."""
import hashlib

EXTRACT_THRESHOLD_BYTES = 8192

_EVENTS = []
_ACTIVE_CAS = None
_COLD_STORE = {}


def _to_bytes(data):
    if isinstance(data, str):
        return data.encode("utf-8")
    return bytes(data)


def _pointer_for(data):
    return "blob://" + hashlib.sha256(data).hexdigest()


def _put_cold(data):
    pointer = _pointer_for(data)
    _COLD_STORE[pointer] = data
    return pointer


class BlobCas:
    def __init__(self):
        global _ACTIVE_CAS
        self._blobs = {}
        self._refs = {}
        _ACTIVE_CAS = self

    def put(self, data, ref):
        data = _to_bytes(data)
        pointer = _pointer_for(data)
        entry = self._blobs.setdefault(pointer, {"data": data, "refs": set()})
        entry["refs"].add(ref)
        self._refs[ref] = pointer
        return pointer

    def ref_count(self, pointer):
        entry = self._blobs.get(pointer)
        return len(entry["refs"]) if entry is not None else 0

    def resolve(self, pointer):
        return self._blobs[pointer]["data"]

    def release(self, ref):
        pointer = self._refs.pop(ref, None)
        if pointer is not None and pointer in self._blobs:
            self._blobs[pointer]["refs"].discard(ref)

    def evidence_events(self):
        return list(_EVENTS)


def should_extract(size_bytes):
    return size_bytes >= EXTRACT_THRESHOLD_BYTES


def patch_pointer(diff, base_sha):
    data = _to_bytes(diff)
    return {"diff": diff, "base_sha": base_sha, "pointer": _put_cold(data)}


def transcript_tail(lines, max_lines=200, max_bytes=65536):
    lines = [str(line) for line in lines]
    selected = []
    total = 0
    for line in reversed(lines):
        if len(selected) >= max_lines:
            break
        extra = len(line.encode("utf-8")) + (1 if selected else 0)
        if total + extra > max_bytes:
            break
        selected.append(line)
        total += extra
    tail_lines = selected[::-1]
    cold_pointer = _put_cold("\n".join(lines).encode("utf-8"))
    start = len(lines) - len(tail_lines)
    return {
        "tail": "\n".join(tail_lines),
        "index": list(range(start, len(lines))),
        "cold_pointer": cold_pointer,
        "total_lines": len(lines),
    }


def _record_sweep(refused, dry_run, deleted, missing):
    _EVENTS.append(
        {
            "event": "blob_ref_count_sweep",
            "refused": refused,
            "dry_run": bool(dry_run),
            "deleted": list(deleted),
            "missing": list(missing),
        }
    )


def sweep(mark, dry_run):
    cas = _ACTIVE_CAS
    if cas is None:
        return {"refused": mark is None, "deleted": [], "missing": []}

    live = {pointer for pointer, entry in cas._blobs.items() if entry["refs"]}
    missing = sorted(live) if mark is None else sorted(live - set(mark))

    if mark is None or missing:
        _record_sweep(True, dry_run, [], missing)
        return {"refused": True, "deleted": [], "missing": missing}

    candidates = sorted(
        pointer for pointer, entry in cas._blobs.items() if not entry["refs"]
    )
    if not dry_run:
        for pointer in candidates:
            cas._blobs.pop(pointer, None)
    _record_sweep(False, dry_run, candidates, [])
    return {"refused": False, "deleted": list(candidates), "missing": []}


def retention_due(done_at_days_ago, ref_count):
    return done_at_days_ago >= 90 and ref_count == 0


def overlimit(df_pct, blobcas_bytes, db_bytes, envelope_daily_new):
    values = {
        "df_pct": df_pct,
        "blobcas_bytes": blobcas_bytes,
        "db_bytes": db_bytes,
        "envelope_daily_new": envelope_daily_new,
    }
    limits = {
        "df_pct": 70,
        "blobcas_bytes": 1_000_000_000,
        "db_bytes": 2_000_000_000,
        "envelope_daily_new": 500,
    }
    flags = {key: values[key] > limit for key, limit in limits.items()}
    flags.update({f"{key}_value": value for key, value in values.items()})
    flags["triggered"] = any(flags[key] for key in limits)
    return flags


def keeper_line(blobcas_bytes, sweep_count, overlimit_state):
    parts = [f"blobcas={blobcas_bytes}B", f"sweep={sweep_count}"]
    if overlimit_state.get("triggered"):
        df_val = overlimit_state.get("df_pct_value")
        parts.extend(
            [
                f"OVERLIMIT df={df_val}%",
                f"blobcas_bytes={overlimit_state.get('blobcas_bytes_value', blobcas_bytes)}",
                "status=OVERLIMIT",
            ]
        )
    else:
        parts.append("status=ok")
    return " ".join(parts)


def lifecycle_state(enabled):
    return {
        "enabled": bool(enabled),
        "presentation": "active" if enabled else "neutral_empty",
        "requires_full_mark_rebuild": bool(enabled),
        "history_retained": True,
    }


def cold_restore(pointer, expected_sha256):
    data = _COLD_STORE.get(pointer)
    if data is None:
        raise ValueError(f"cold blob not found: {pointer}")
    data = bytes(data)
    if hashlib.sha256(data).hexdigest() != expected_sha256:
        raise ValueError("cold restore sha256 mismatch")
    return data


def revision_watermark(prev, new):
    return max(prev, new)
