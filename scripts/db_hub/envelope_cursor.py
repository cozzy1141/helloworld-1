"""Minimal incremental envelope harvest, reconcile and zstd bundle helpers.

zstd backend preference:
  1. stdlib ``compression.zstd`` (Python 3.14+, no third-party dependency)
  2. third-party ``zstandard`` package
  3. explicit ``ImportError`` when neither backend is available

Both backends emit/consume standard zstd frames; round-trips are guaranteed on
the same backend, and frames are also interoperable across backends because
they are standard zstd frames (no custom framing).
"""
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
    """Return ``(backend_name, module)`` for the best available zstd backend."""
    try:
        from compression import zstd
        return "stdlib", zstd
    except ImportError:
        pass
    try:
        import zstandard
        return "zstandard", zstandard
    except ImportError as exc:
        raise ImportError(
            "zstd backend required: use Python 3.14+ (compression.zstd) "
            "or install the zstandard package"
        ) from exc


def _compress_zstd(raw, level=3):
    backend, zstd = _require_zstd()
    if backend == "stdlib":
        return zstd.compress(raw, level=level)
    return zstd.ZstdCompressor(level=level).compress(raw)


def _decompress_zstd(data):
    backend, zstd = _require_zstd()
    data = bytes(data)
    if backend == "stdlib":
        return zstd.decompress(data)
    return zstd.ZstdDecompressor().decompress(data)


def _valid_fingerprint(item):
    """Return the usable fingerprint string for an item, else ``None``."""
    if not isinstance(item, dict):
        return None
    fingerprint = item.get("fingerprint")
    if isinstance(fingerprint, str) and fingerprint.strip():
        return fingerprint
    return None


def _collect_fingerprints(files, seen):
    """Deduplicate valid fingerprints into ``seen`` and tally the batch."""
    inserted = 0
    quarantined = 0
    for item in files or ():
        fingerprint = _valid_fingerprint(item)
        if fingerprint is None:
            quarantined += 1
            continue
        if fingerprint in seen:
            continue
        seen.add(fingerprint)
        inserted += 1
    return inserted, quarantined


def harvest(files, cursor):
    """Harvest envelope files once per fingerprint and return cursor facts."""
    seen = set(cursor or ())
    inserted, quarantined = _collect_fingerprints(files, seen)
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
    raw = json.dumps(
        files,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return _compress_zstd(raw, level=3)


def unbundle_zstd(data):
    """Restore the original file list from a zstd bundle."""
    raw = _decompress_zstd(data)
    return json.loads(raw.decode("utf-8"))
