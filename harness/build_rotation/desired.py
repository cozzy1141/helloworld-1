#!/usr/bin/env python3
"""Desired derivation, split by account (build / session). Pure stdlib.

Canonical kinds are session/build (harness/kinds.py, C2).  Legacy
field/kind spellings (defined only in harness/kinds.py) are entry
aliases only: normalized once here, traced as alias_mapped in
reasons, and never emitted.  Conflicting spellings of one quantity
make that field UNKNOWN (canonical name in unknown_fields).

Formula (per account, never netted across accounts):

    queue_derived[kind] = busy[kind] + depth[kind]   if depth > 0
                        = busy[kind]                 if depth == 0 (drain)
    desired[kind]       = max(floor[kind], queue_derived[kind])
    floor[session]      = max(min_session, desired_session_explicit or 0)
    floor[build]        = max(min_build,   desired_build_explicit   or 0)

i.e. the headline ``desired = max(min_session, queue-derived)`` applies
inside the session account; build desired is queue-derived (plus any
explicit floor).  Accounts are summed for reporting only -- a build
surplus never offsets a session deficit and vice versa (分账不互抢).

Two different queues, deliberately not conflated:
  * ``demand`` -- work waiting for a lease: [{id, kind, state}] with
    state queued|claiming|running (terminal states are ignored).
    This *raises* desired.
  * ``queue``  -- create requests already queued (reconciler.py
    semantics): [{id, kind}].  This is *coverage* and lowers deficit.
    It is handled in rotation_adapter, not here.

Missing/invalid input is UNKNOWN per account, never filled with 0:
  * min_session missing and no explicit desired_session -> session
    floor unknown (queue-derived is only a lower bound).
  * demand missing -> queue-derived unknown for both accounts, but a
    known floor is still a safe lower bound for desired.
Callers get ``desired`` (exact, or None), ``desired_lower_bound``
(always safe to ensure up to), and ``unknown_fields``.

No finite cap is invented: ``max_leases[kind]`` defaults to None
(unlimited); a cap applies only when explicitly configured, and is
then reported in reasons.
"""
from harness.kinds import (KINDS, normalize_kind, normalize_kind_map,
                           normalize_snapshot_keys)

DEMAND_STATES = ("queued", "claiming", "running")
TERMINAL_STATES = ("succeeded", "failed", "cancelled", "canceled")


def _is_nonneg_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _floor(snapshot, kind, unknown_fields):
    """Return (floor_or_None, source_str).  Snapshot is already
    alias-normalized: only canonical field names appear here."""
    explicit_key = "desired_" + kind
    min_key = "min_" + kind
    candidates = []
    if min_key in snapshot:
        if _is_nonneg_int(snapshot[min_key]):
            candidates.append((snapshot[min_key], min_key))
        else:
            unknown_fields.append(min_key)
    # min_session absent is fine if an explicit desired_session exists;
    # min_build absent simply means no build floor.
    if explicit_key in snapshot:
        if _is_nonneg_int(snapshot[explicit_key]):
            candidates.append((snapshot[explicit_key], explicit_key))
        else:
            unknown_fields.append(explicit_key)
    if candidates:
        value, source = max(candidates)
        return value, source
    if kind == "session":
        unknown_fields.append("min_session")
    return (0, "none") if kind == "build" else (None, "unknown")


def derive_desired(snapshot, max_leases=None):
    """Derive per-account desired from a tick snapshot dict.

    snapshot keys: min_session?, min_build?, desired_build?,
    desired_session?, demand? [{id, kind, state}] (legacy spellings
    accepted at this entry point only, see harness/kinds.py).
    max_leases: optional {kind: int|None} explicit caps (legacy kind
    key likewise entry-only).
    Returns dict with accounts{kind:{floor, floor_source, depth, busy,
    queue_derived, desired, desired_lower_bound, capped}}, status
    ok|partial_unknown|unknown, unknown_fields, reasons.
    """
    if not isinstance(snapshot, dict):
        return {
            "status": "unknown",
            "unknown_fields": ["snapshot"],
            "accounts": {k: _empty_account() for k in KINDS},
            "reasons": ["snapshot: expected object"],
        }
    unknown_fields = []
    reasons = []
    # Entry normalization, exactly once: legacy field names fold to
    # canonical; conflicting spellings poison the field (UNKNOWN
    # under its canonical name), never a guessed pick.
    snapshot, conflict_fields = normalize_snapshot_keys(
        snapshot, reasons=reasons)
    unknown_fields.extend(conflict_fields)
    if max_leases is None:
        caps = {}
    elif not isinstance(max_leases, dict):
        unknown_fields.append("max_leases")
        caps = {}
    else:
        caps, cap_conflicts, cap_unknown = normalize_kind_map(
            max_leases, reasons=reasons)
        unknown_fields.extend("max_leases." + k
                              for k in sorted(cap_conflicts))
        unknown_fields.extend("max_leases.%s" % (k,)
                              for k in cap_unknown)

    # --- demand queue -> depth/busy per kind ---------------------------
    depth = {k: 0 for k in KINDS}
    busy = {k: 0 for k in KINDS}
    demand_known = True
    demand_unknown_kinds = set()
    if "demand" not in snapshot:
        # Known-zero only when the caller pinned both desireds explicitly;
        # otherwise queue-derived demand is unmeasured.
        if not ("desired_build" in snapshot and "desired_session" in snapshot):
            demand_known = False
            unknown_fields.append("demand")
    elif not isinstance(snapshot["demand"], list):
        demand_known = False
        unknown_fields.append("demand")
    else:
        seen_ids = set()
        for i, entry in enumerate(snapshot["demand"]):
            prefix = "demand[%d]" % i
            if not isinstance(entry, dict):
                demand_known = False
                unknown_fields.append(prefix)
                continue
            kind = normalize_kind(entry.get("kind"), reasons=reasons)
            if kind is None:
                # Could belong to either account: freeze queue-derived
                # for both, floors remain safe lower bounds.
                demand_known = False
                unknown_fields.append(prefix + ".kind")
                continue
            state = entry.get("state", "queued")
            if state in TERMINAL_STATES:
                continue
            if state not in DEMAND_STATES:
                demand_unknown_kinds.add(kind)
                unknown_fields.append(prefix + ".state")
                continue
            eid = entry.get("id")
            if eid in (None, "") or isinstance(eid, bool) \
                    or not isinstance(eid, (str, int)):
                demand_unknown_kinds.add(kind)
                unknown_fields.append(prefix + ".id")
                continue
            if eid in seen_ids:
                demand_unknown_kinds.add(kind)
                unknown_fields.append(prefix + ".id(duplicate)")
                continue
            seen_ids.add(eid)
            if state == "queued":
                depth[kind] += 1
            else:
                busy[kind] += 1

    accounts = {}
    for kind in KINDS:
        floor, floor_source = _floor(snapshot, kind, unknown_fields)
        derived_known = demand_known and kind not in demand_unknown_kinds
        if derived_known:
            queue_derived = busy[kind] + depth[kind] if depth[kind] > 0 \
                else busy[kind]
        else:
            queue_derived = None
        lower_candidates = [v for v in (floor, queue_derived) if v is not None]
        lower = max(lower_candidates) if lower_candidates else None
        if kind == "build" and floor_source == "none" \
                and queue_derived is None:
            # No explicit build floor and demand unmeasured: desired is
            # UNKNOWN, not a known 0 (missing desired_build case).
            lower = None
        exact = None
        if floor is not None and queue_derived is not None:
            exact = max(floor, queue_derived)
        cap = caps.get(kind)
        capped = False
        if cap is not None:
            if not _is_nonneg_int(cap):
                unknown_fields.append("max_leases." + kind)
                cap = None
            else:
                if exact is not None and exact > cap:
                    exact, capped = cap, True
                if lower is not None and lower > cap:
                    lower, capped = cap, True
        accounts[kind] = {
            "floor": floor,
            "floor_source": floor_source,
            "depth": depth[kind] if derived_known else None,
            "busy": busy[kind] if derived_known else None,
            "queue_derived": queue_derived,
            "desired": exact,
            "desired_lower_bound": lower,
            "capped": capped,
        }
        reasons.append(
            "%s: floor=%s(%s) depth=%s busy=%s queue_derived=%s desired=%s"
            % (kind, floor, floor_source,
               accounts[kind]["depth"], accounts[kind]["busy"],
               queue_derived, exact))
        if capped:
            reasons.append("%s: desired capped by explicit max_leases=%d"
                           % (kind, cap))

    unknown_fields = list(dict.fromkeys(unknown_fields))
    if all(a["desired"] is not None for a in accounts.values()) \
            and not unknown_fields:
        status = "ok"
    elif any(a["desired_lower_bound"] is not None
             for a in accounts.values()):
        status = "partial_unknown"
    else:
        status = "unknown"
    return {"status": status, "unknown_fields": unknown_fields,
            "accounts": accounts, "reasons": reasons}


def _empty_account():
    return {"floor": None, "floor_source": "unknown", "depth": None,
            "busy": None, "queue_derived": None, "desired": None,
            "desired_lower_bound": None, "capped": False}
