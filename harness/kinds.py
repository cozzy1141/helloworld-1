#!/usr/bin/env python3
"""Canonical lease kinds: the single definition point (C2).

Canonical kinds are exactly ``session`` and ``build``.  ``serving`` is
not a third kind and not a parallel account name; it is the legacy
entry alias of the session account in old desired config / snapshots
/ persisted state, mapped once at the entry normalization layer:
``serving -> session`` (``build -> build`` unchanged).

Boundaries:
  * Aliases live only at entry points: external snapshot fields
    (``min_serving`` / ``desired_serving``), ``leases.role``,
    ``demand.kind``, ``queue.kind``, ``max_leases`` keys, old
    persisted state import, and old lease kind tags.  Entry helpers
    here normalize them and leave an ``alias_mapped:<old>-><new>``
    trace in reasons (migration is observable, never silent).
  * Internal state and every output (accounts / deficit / ledger /
    by_kind / actions / deferred / pending / unknown_fields / new
    state / CLI) carry canonical names only.  Internal APIs reject
    ``serving`` as an unknown kind (fail-closed); they never remap a
    second time, so a missed rename surfaces instead of hiding.
  * Conflict does not guess: when the same quantity arrives under
    both names with unequal values, the field is UNKNOWN (reported
    under its canonical name); equal values deduplicate.  An invalid
    value under either name poisons the field the same way.
  * Alias exit condition: once true-tree producers grep to zero
    ``serving`` output and a shadow tick window shows zero
    ``alias_mapped`` hits, delete LEGACY_*_ALIASES and the entry
    normalization.  Until then, do not spread the alias into new
    code.  ``min_serving`` is the pre-existing external config name;
    the other serving outputs have no external contract and are
    canonical from merge time.

Order semantics are deliberate and must not be "unified" in passing:
KINDS is report order (build first, as before), ALLOCATION_ORDER is
allocation priority (session waterline first, build after).

``harness/build_lease.py`` deliberately does not import this module:
it is embedded whole into the build lease cell and must stay
self-contained.  Consistency between LeaseKind and KINDS is locked
by test, not by import.
"""

KINDS = ("build", "session")
ALLOCATION_ORDER = ("session", "build")

LEGACY_KIND_ALIASES = {"serving": "session"}
LEGACY_FIELD_ALIASES = {
    "min_serving": "min_session",
    "desired_serving": "desired_session",
}


def alias_reason(old, new):
    return "alias_mapped:%s->%s" % (old, new)


def _conflict_reason(old, new):
    return "alias_conflict:%s->%s" % (old, new)


def _trace(reasons, text):
    if reasons is not None and text not in reasons:
        reasons.append(text)


def is_canonical_kind(value):
    return isinstance(value, str) and value in KINDS


def normalize_kind(value, reasons=None):
    """Entry normalization: canonical kind, or None if unknown.

    ``serving`` maps to ``session`` with an alias_mapped trace.
    Unknown values (including non-strings) return None; the caller
    decides freeze vs raise.  Internal APIs must not call this --
    they use require_canonical_kind and fail closed.
    """
    if is_canonical_kind(value):
        return value
    if isinstance(value, str) and value in LEGACY_KIND_ALIASES:
        canonical = LEGACY_KIND_ALIASES[value]
        _trace(reasons, alias_reason(value, canonical))
        return canonical
    return None


def require_canonical_kind(value):
    """Internal gate: return value if canonical, else raise.

    ``serving`` raises here on purpose: mapping happens exactly
    once, at the entry layer.
    """
    if not is_canonical_kind(value):
        raise ValueError("unknown kind %r" % (value,))
    return value


def _same_value(a, b):
    # Type-sensitive: True is not 1, "2" is not 2, 2.0 is not 2.
    return type(a) is type(b) and a == b


def resolve_aliased_field(mapping, canonical, legacy, reasons=None):
    """Resolve one quantity that may arrive under a legacy name.

    Returns (present, value, conflict):
      * neither name present -> (False, None, False)
      * one name present     -> (True, value, False); legacy-only
        leaves an alias_mapped trace
      * both, equal values   -> (True, value, False), deduplicated,
        alias_mapped trace left (the legacy name was seen)
      * both, unequal values -> (False, None, True): the field is
        UNKNOWN; caller records the canonical name in
        unknown_fields and must not pick a side (no max, no
        new-name-wins).  An invalid value under either name lands
        here too whenever it differs from the other name's value;
        a lone invalid value is passed through for the caller's
        own validation to poison under the canonical name.
    """
    has_canonical = canonical in mapping
    has_legacy = legacy in mapping
    if not has_canonical and not has_legacy:
        return (False, None, False)
    if has_canonical and has_legacy:
        if _same_value(mapping[canonical], mapping[legacy]):
            _trace(reasons, alias_reason(legacy, canonical))
            return (True, mapping[canonical], False)
        _trace(reasons, _conflict_reason(legacy, canonical))
        return (False, None, True)
    if has_legacy:
        _trace(reasons, alias_reason(legacy, canonical))
        return (True, mapping[legacy], False)
    return (True, mapping[canonical], False)


def normalize_snapshot_keys(snapshot, reasons=None):
    """Normalize legacy snapshot field names to canonical.

    Returns (normalized_copy, conflict_fields) where conflict_fields
    lists canonical field names whose two spellings disagreed (the
    key is removed from the copy: the field is UNKNOWN, never
    guessed).  The input dict is not mutated.  Only the field-name
    layer is handled here; kind values inside leases/demand/queue
    go through normalize_kind at their own entry points.
    """
    normalized = dict(snapshot)
    conflicts = []
    for legacy, canonical in LEGACY_FIELD_ALIASES.items():
        present, value, conflict = resolve_aliased_field(
            snapshot, canonical, legacy, reasons=reasons)
        normalized.pop(legacy, None)
        if conflict:
            normalized.pop(canonical, None)
            conflicts.append(canonical)
        elif present:
            normalized[canonical] = value
    return normalized, conflicts


def normalize_kind_map(mapping, reasons=None):
    """Normalize a {kind: value} entry map (e.g. max_leases).

    Returns (normalized, conflict_kinds, unknown_keys):
      * legacy kind keys map to canonical with an alias_mapped trace
      * canonical + legacy with equal values deduplicate; unequal
        values drop the kind into conflict_kinds (field UNKNOWN,
        caller records it; no side is picked)
      * unknown keys are listed, never silently swallowed, and are
        not carried into the normalized map
    """
    normalized = {}
    conflicts = set()
    unknown = []
    for key, value in mapping.items():
        canonical = normalize_kind(key)  # trace only once resolved
        if canonical is None:
            unknown.append(key)
            continue
        if key != canonical:
            _trace(reasons, alias_reason(key, canonical))
        if canonical in normalized or canonical in conflicts:
            if canonical in conflicts:
                continue
            if _same_value(normalized[canonical], value):
                continue
            del normalized[canonical]
            conflicts.add(canonical)
        else:
            normalized[canonical] = value
    # A conflict traced as alias_mapped above (legacy seen first)
    # must not also claim a successful mapping.
    if conflicts and reasons is not None:
        for legacy, canonical in LEGACY_KIND_ALIASES.items():
            if canonical in conflicts:
                mapped = alias_reason(legacy, canonical)
                if mapped in reasons:
                    reasons.remove(mapped)
                _trace(reasons, _conflict_reason(legacy, canonical))
    return normalized, conflicts, unknown


def migrate_kind_section(section, combine):
    """Migrate one persisted {kind: value} state section.

    Legacy kind keys fold into canonical via combine(canonical_value,
    legacy_value) when both are present (ledger counts add,
    fail_streak / backoff_until take max -- the caller owns that
    choice).  Unknown kinds raise ValueError: state import is an
    entry point for the known alias only, not a guessing layer.
    Missing kinds are not filled; the caller validates completeness
    after migration.
    """
    if not isinstance(section, dict):
        raise ValueError("state section: expected object")
    migrated = {}
    for key, value in section.items():
        canonical = normalize_kind(key)
        if canonical is None:
            raise ValueError("state section: unknown kind %r" % (key,))
        if canonical in migrated:
            migrated[canonical] = combine(migrated[canonical], value) \
                if key != canonical else combine(value, migrated[canonical])
        else:
            migrated[canonical] = value
    return migrated


def snapshot_pins_desired(snapshot):
    """True when both accounts' desired are pinned explicitly
    (canonical or legacy spelling), so callers may omit the
    coverage queue.  Keeps the legacy literals in this module."""
    session_keys = ["desired_session"] + [
        legacy for legacy, canonical in LEGACY_FIELD_ALIASES.items()
        if canonical == "desired_session"]
    return "desired_build" in snapshot and any(
        key in snapshot for key in session_keys)
