"""Minimal db-hub-p3 blobs implementation (green phase)."""
import hashlib

EXTRACT_THRESHOLD_BYTES = 8192

_EVENTS = []
_ACTIVE_CAS = None
_COLD_STORE = {}


def _pointer_for(data):
    return "blob://" + hashlib.sha256(data).hexdigest()


class BlobCas:
    def __init__(self):
        global _ACTIVE_CAS
        self._blobs = {}
        self._refs = {}
        _ACTIVE_CAS = self

    def put(self, data, ref):
        if isinstance(data, str):
            data = data.encode("utf-8")
        data = bytes(data)
        pointer = _pointer_for(data)
        entry = self._blobs.get(pointer)
        if entry is None:
            entry = {"data": data, "refs": set()}
            self._blobs[pointer] = entry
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
        if pointer is None:
            return
        entry = self._blobs.get(pointer)
        if entry is not None:
            entry["refs"].discard(ref)

    def evidence_events(self):
        return list(_EVENTS)


def should_extract(size_bytes):
    return size_bytes >= EXTRACT_THRESHOLD_BYTES


def patch_pointer(diff, base_sha):
    data = diff.encode("utf-8") if isinstance(diff, str) else bytes(diff)
    pointer = _pointer_for(data)
    _COLD_STORE[pointer] = data
    return {"diff": diff, "base_sha": base_sha, "pointer": pointer}


def transcript_tail(lines, max_lines=200, max_bytes=65536):
    lines = [str(line) for line in lines]
    selected = []
    total = 0
    for line in reversed(lines):
        if len(selected) >= max_lines:
            break
        size = len(line.encode("utf-8"))
        extra = size + (1 if selected else 0)
        if total + extra > max_bytes:
            break
        selected.append(line)
        total += extra
    tail_lines = list(reversed(selected))
    tail = "\n".join(tail_lines)
    full_text = "\n".join(lines)
    full_bytes = full_text.encode("utf-8")
    cold_pointer = _pointer_for(full_bytes)
    _COLD_STORE[cold_pointer] = full_bytes
    start = max(0, len(lines) - len(tail_lines))
    return {
        "tail": tail,
        "index": list(range(start, len(lines))),
        "cold_pointer": cold_pointer,
        "total_lines": len(lines),
    }


def sweep(mark, dry_run):
    cas = _ACTIVE_CAS
    if cas is None:
        missing = []
        refused = mark is None or bool(missing)
        return {"refused": refused, "deleted": [], "missing": missing}

    live = {
        pointer
        for pointer, entry in cas._blobs.items()
        if len(entry["refs"]) > 0
    }
    if mark is None:
        missing = sorted(live)
        refused = True
    else:
        mark_set = set(mark)
        missing = sorted(live - mark_set)
        refused = bool(missing)

    if refused:
        result = {"refused": True, "deleted": [], "missing": missing}
        _EVENTS.append(
            {
                "event": "blob_ref_count_sweep",
                "refused": True,
                "dry_run": bool(dry_run),
                "deleted": [],
                "missing": list(missing),
            }
        )
        return result

    candidates = sorted(
        pointer
        for pointer, entry in cas._blobs.items()
        if len(entry["refs"]) == 0
    )
    deleted = list(candidates)
    if not dry_run:
        for pointer in candidates:
            cas._blobs.pop(pointer, None)

    _EVENTS.append(
        {
            "event": "blob_ref_count_sweep",
            "refused": False,
            "dry_run": bool(dry_run),
            "deleted": list(deleted),
            "missing": [],
        }
    )
    return {"refused": False, "deleted": deleted, "missing": []}


def retention_due(done_at_days_ago, ref_count):
    return done_at_days_ago >= 90 and ref_count == 0


def overlimit(df_pct, blobcas_bytes, db_bytes, envelope_daily_new):
    flags = {
        "df_pct": df_pct > 70,
        "blobcas_bytes": blobcas_bytes > 1_000_000_000,
        "db_bytes": db_bytes > 2_000_000_000,
        "envelope_daily_new": envelope_daily_new > 500,
    }
    flags["df_pct_value"] = df_pct
    flags["blobcas_bytes_value"] = blobcas_bytes
    flags["db_bytes_value"] = db_bytes
    flags["envelope_daily_new_value"] = envelope_daily_new
    flags["triggered"] = any(
        flags[k]
        for k in ("df_pct", "blobcas_bytes", "db_bytes", "envelope_daily_new")
    )
    return flags


def keeper_line(blobcas_bytes, sweep_count, overlimit_state):
    parts = [
        f"blobcas={blobcas_bytes}B",
        f"sweep={sweep_count}",
    ]
    if overlimit_state.get("triggered"):
        df_val = overlimit_state.get("df_pct_value")
        parts.append(f"OVERLIMIT df={df_val}%")
        parts.append(
            f"blobcas_bytes={overlimit_state.get('blobcas_bytes_value', blobcas_bytes)}"
        )
        parts.append(f"status=OVERLIMIT")
    else:
        parts.append("status=ok")
    return " ".join(parts)


def lifecycle_state(enabled):
    if enabled:
        return {
            "enabled": True,
            "presentation": "active",
            "requires_full_mark_rebuild": True,
            "history_retained": True,
        }
    return {
        "enabled": False,
        "presentation": "neutral_empty",
        "history_retained": True,
        "requires_full_mark_rebuild": False,
    }


def cold_restore(pointer, expected_sha256):
    data = _COLD_STORE.get(pointer)
    if data is None and pointer.startswith("blob://"):
        data = _COLD_STORE.get(pointer)
    if data is None:
        raise ValueError(f"cold blob not found: {pointer}")
    data = bytes(data)
    actual = hashlib.sha256(data).hexdigest()
    if actual != expected_sha256:
        raise ValueError("cold restore sha256 mismatch")
    return data


def revision_watermark(prev, new):
    return max(prev, new)
