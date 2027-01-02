"""Minimal incremental envelope harvest, reconcile and zstd bundle helpers."""
import json

KEYWORD = "envelope_cursor_harvest"
ALERT_THRESHOLD = 500
RECONCILE_KEYS = (
    "candidate",
    "applied",
    "unknown",
    "skipped",
    "mismatch",
    "gate_events",
)


def _require_zstd():
    try:
        import zstandard
    except ImportError as exc:
        raise ImportError(
            "zstandard is required for envelope zstd bundles"
        ) from exc
    return zstandard


def harvest(files, cursor):
    """Harvest envelope files once per fingerprint and return cursor facts."""
    seen = set(cursor or ())
    inserted = 0
    quarantined = 0

    for item in files or ():
        if not isinstance(item, dict):
            quarantined += 1
            continue
        fingerprint = item.get("fingerprint")
        if not isinstance(fingerprint, str) or not fingerprint.strip():
            quarantined += 1
            continue
        if fingerprint in seen:
            continue
        seen.add(fingerprint)
        inserted += 1

    return {
        "inserted": inserted,
        "quarantined": quarantined,
        "cursor": sorted(seen),
        "alert": inserted > ALERT_THRESHOLD,
        "keyword": KEYWORD,
    }


def reconcile(file_counts, db_counts):
    """Return file-minus-db drift for each reconcile dimension."""
    file_counts = file_counts or {}
    db_counts = db_counts or {}
    return {
        key: int(file_counts.get(key, 0)) - int(db_counts.get(key, 0))
        for key in RECONCILE_KEYS
    }


def bundle_zstd(files):
    """Bundle a whole batch of files into a single zstd frame."""
    zstandard = _require_zstd()
    raw = json.dumps(
        files,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return zstandard.ZstdCompressor(level=3).compress(raw)


def unbundle_zstd(data):
    """Restore the original file list from a zstd bundle."""
    zstandard = _require_zstd()
    raw = zstandard.ZstdDecompressor().decompress(bytes(data))
    return json.loads(raw.decode("utf-8"))
