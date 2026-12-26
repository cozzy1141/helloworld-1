#!/usr/bin/env python3
"""Adapter: rotation_controller tick -> desired/budget/backoff plan.

One tick:
  snapshot {min_session, desired_build?, desired_session?, min_build?,
            leases[{id,role,state}], queue[{id,kind}],
            demand[{id,kind,state}]}
    -> derive desired per account (desired.py:
       desired = max(floor, queue-derived), 分账不互抢)
    -> committed per account = leases starting|active of that role
       (failed/draining/lost never count) + create-queue coverage
       of that kind + adapter-materialized pending starting records
    -> deficit = max(0, desired_lower_bound - committed)
    -> shared create budget allocates session-first, per-kind ledger,
       backoff defers (create_budget.py)
    -> actions ensure_build/ensure_session/hold/wait + deferred list

UNKNOWN discipline (INVESTIGATE §5): missing != 0.  A frozen account
holds with null counts; the other account still acts.  When only the
queue-derived part is unknown, ensuring up to the known floor
(min_session) is a safe lower bound and proceeds, flagged
partial_unknown.  leases missing / lease role missing / cross-role
duplicate id freeze both accounts.

Controller protocol (any of, tried in order per ensure action):
  controller.ensure(kind, count) -> accepted count | bool | dict
      {accepted: n, success: bool?, error_code: str?}
  controller.ensure_build(count) / controller.ensure_session(count)
Accepted creates are materialized as pending starting records
(pending-<kind>-<seq>) and counted as committed on later ticks until
the real lease id appears in a snapshot, the create is reported
failed, or pending_ttl_s expires -- this is the anti-duplicate-ensure
discipline.  Without a controller, tick() is plan-only: budget is
still reserved (conservative anti-burn) unless dry_run=True, and the
caller confirms real creates via confirm_ensure()/record_result().

CLI (plan + persisted budget/pending state, for a shell-driven
rotation_controller):
  python3 rotation_adapter.py snapshot.json [--state state.json]
                              [--dry-run] [--now-ts N]
  exit 0 = ok, 2 = any UNKNOWN (plan still printed as JSON).
"""
import argparse
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
# CLI 直跑时 harness 包在仓根下（build_rotation 上两级），补入 path
sys.path.insert(0, os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))))

from harness.build_rotation.create_budget import SharedCreateBudget  # noqa: E402
from harness.build_rotation.desired import derive_desired  # noqa: E402
from harness.kinds import (KINDS, normalize_kind,  # noqa: E402
                           require_canonical_kind, snapshot_pins_desired)

COUNTED_STATES = ("starting", "active")
KNOWN_STATES = COUNTED_STATES + ("failed", "draining", "lost")


class RotationTickAdapter:
    def __init__(self, controller=None, budget=None, max_leases=None,
                 pending_ttl_s=600, clock=time.time):
        self.controller = controller
        self.budget = budget if budget is not None else SharedCreateBudget(
            clock=clock)
        self.max_leases = max_leases
        self.pending_ttl_s = pending_ttl_s
        self.clock = clock
        self._pending = []  # [{id, role, state:"starting", since}]
        self._seq = 0

    # -- snapshot accounting ---------------------------------------------
    def _account_snapshot(self, snapshot, now):
        """Return (committed, create_queued, frozen, unknown_fields,
        reasons).  committed/create_queued values are None when frozen."""
        unknown, reasons = [], []
        frozen = set()
        committed = {k: 0 for k in KINDS}
        create_queued = {k: 0 for k in KINDS}

        leases = snapshot.get("leases")
        if not isinstance(leases, list):
            frozen.update(KINDS)
            unknown.append("leases")
            leases = []
        seen = {}
        snapshot_ids = set()
        for i, lease in enumerate(leases):
            prefix = "leases[%d]" % i
            if not isinstance(lease, dict):
                frozen.update(KINDS)
                unknown.append(prefix)
                continue
            lid, state = lease.get("id"), lease.get("state")
            # Entry normalization: legacy role alias -> session,
            # traced; after this point only canonical roles exist,
            # so a same-id session+legacy pair is a same-account
            # duplicate (freeze session), not a cross-role double
            # freeze.
            role = normalize_kind(lease.get("role"), reasons=reasons)
            if lid in (None, "") or isinstance(lid, bool) \
                    or not isinstance(lid, (str, int)):
                unknown.append(prefix + ".id")
                if role in KINDS:
                    frozen.add(role)
                else:
                    frozen.update(KINDS)
                continue
            snapshot_ids.add(lid)
            if role is None:
                frozen.update(KINDS)  # could belong to either account
                unknown.append(prefix + ".role")
                continue
            if lid in seen:
                unknown.append(prefix + ".id(duplicate)")
                if seen[lid] != role:
                    frozen.update(KINDS)  # double-count防线
                else:
                    frozen.add(role)
                continue
            seen[lid] = role
            if state not in KNOWN_STATES:
                frozen.add(role)
                unknown.append(prefix + ".state")
                continue
            if state in COUNTED_STATES:
                committed[role] += 1
            else:
                reasons.append("%s_excluded:%s" % (state, lid))

        # Pending starting records materialized by earlier ticks count
        # as committed until the real lease shows up / TTL / failure.
        live_pending = []
        for p in self._pending:
            if p["id"] in snapshot_ids:
                continue  # real record took over
            if now - p["since"] > self.pending_ttl_s:
                reasons.append("pending_expired:%s" % p["id"])
                continue
            live_pending.append(p)
            committed[p["role"]] += 1
        self._pending = live_pending

        queue = snapshot.get("queue")
        if queue is None and snapshot_pins_desired(snapshot):
            queue = []  # explicit-desired callers may omit coverage queue
        if not isinstance(queue, list):
            frozen.update(KINDS)
            unknown.append("queue")
            queue = []
        qseen = set()
        for i, entry in enumerate(queue):
            prefix = "queue[%d]" % i
            kind = normalize_kind(entry.get("kind"), reasons=reasons) \
                if isinstance(entry, dict) else None
            if kind is None or entry.get("id") in (None, ""):
                frozen.update(KINDS)
                unknown.append(prefix + ".kind/id")
                continue
            if entry["id"] in qseen:
                frozen.add(kind)
                unknown.append(prefix + ".id(duplicate)")
                continue
            qseen.add(entry["id"])
            create_queued[kind] += 1

        for kind in frozen:
            committed[kind] = None
            create_queued[kind] = None
        return committed, create_queued, frozen, unknown, reasons

    # -- tick --------------------------------------------------------------
    def tick(self, snapshot, now=None, dry_run=False):
        now = self.clock() if now is None else now
        if not isinstance(snapshot, dict):
            snapshot = {}
            bad_snapshot = True
        else:
            bad_snapshot = False
        derived = derive_desired(snapshot, max_leases=self.max_leases)
        committed, create_queued, frozen, unknown, reasons = \
            self._account_snapshot(snapshot, now)
        unknown = list(dict.fromkeys(
            (["snapshot"] if bad_snapshot else [])
            + derived["unknown_fields"] + unknown))
        reasons = derived["reasons"] + reasons

        deficits, accounts = {}, {}
        for kind in KINDS:
            acct = derived["accounts"][kind]
            target = acct["desired_lower_bound"]
            if kind in frozen or target is None:
                deficits[kind] = 0
                deficit = None
                if target is None:
                    unknown.append("desired_" + kind)
            else:
                deficit = max(0, target - committed[kind]
                              - create_queued[kind])
                deficits[kind] = deficit
            accounts[kind] = dict(
                acct, committed=committed[kind],
                create_queued=create_queued[kind], deficit=deficit,
                frozen=kind in frozen)

        allocation = self.budget.allocate(deficits, now=now,
                                          reserve=not dry_run)
        actions, deferred = [], []
        for kind in KINDS:  # report build first, session second
            alloc = allocation[kind]
            if accounts[kind]["frozen"] or \
                    accounts[kind]["deficit"] is None:
                actions.append({"account": kind, "action": "hold",
                                "count": 0,
                                "reasons": ["unknown:" + ",".join(
                                    u for u in unknown) or "unknown"]})
            elif alloc["granted"] > 0:
                actions.append({
                    "account": kind, "action": "ensure_" + kind,
                    "count": alloc["granted"],
                    "reasons": ["%s_deficit:%d" % (kind, deficits[kind])]})
            elif deficits[kind] > 0:
                actions.append({
                    "account": kind, "action": "wait", "count": 0,
                    "retry_after_s": alloc["retry_after_s"],
                    "reasons": ["create_%s" % alloc["blocked_by"]]})
            else:
                why = "zero_desired" if accounts[kind][
                    "desired_lower_bound"] == 0 else "satisfied"
                actions.append({"account": kind, "action": "hold",
                                "count": 0, "reasons": [why]})
            if alloc["deferred"] > 0:
                deferred.append({"account": kind,
                                 "count": alloc["deferred"],
                                 "blocked_by": alloc["blocked_by"],
                                 "retry_after_s": alloc["retry_after_s"]})
                reasons.append("%s deferred:%d blocked_by=%s retry_after=%ss"
                               % (kind, alloc["deferred"],
                                  alloc["blocked_by"],
                                  alloc["retry_after_s"]))

        dispatch = []
        if self.controller is not None and not dry_run:
            for action in actions:
                if action["action"].startswith("ensure_"):
                    dispatch.append(self._dispatch(
                        action["account"], action["count"], now))

        if unknown and all(a["deficit"] is None
                           for a in accounts.values()):
            status = "unknown"
        elif unknown:
            status = "partial_unknown"
        else:
            status = "ok"
        decision = "ACT" if any(a["action"].startswith("ensure_")
                                for a in actions) else \
            ("HOLD" if status == "ok" else "UNKNOWN")
        return {
            "status": status,
            "decision": decision,
            "unknown_fields": list(dict.fromkeys(unknown)),
            "accounts": accounts,
            "actions": actions,
            "deferred": deferred,
            "dispatch": dispatch,
            "pending": [dict(p) for p in self._pending],
            "budget": self.budget.ledger(now),
            "reasons": reasons,
            "dry_run": dry_run,
        }

    # -- dispatch / outcomes ---------------------------------------------
    def _dispatch(self, kind, count, now):
        fn = getattr(self.controller, "ensure", None)
        try:
            if callable(fn):
                raw = fn(kind, count)
            else:
                raw = getattr(self.controller, "ensure_" + kind)(count)
        except Exception as exc:  # controller failure = create failure
            outcome = self.record_result(kind, False,
                                         error_code=type(exc).__name__,
                                         now=now)
            return {"account": kind, "requested": count, "accepted": 0,
                    "error": str(exc), "outcome": outcome}
        accepted, success, error_code = count, None, None
        if isinstance(raw, bool):
            accepted = count if raw else 0
            success = raw
        elif isinstance(raw, int):
            accepted = max(0, min(count, raw))
        elif isinstance(raw, dict):
            accepted = max(0, min(count, int(raw.get("accepted", count))))
            success = raw.get("success")
            error_code = raw.get("error_code")
        materialized = self.confirm_ensure(kind, accepted, now=now)
        outcome = None
        if success is not None:
            outcome = self.record_result(kind, bool(success),
                                         error_code=error_code, now=now)
        return {"account": kind, "requested": count, "accepted": accepted,
                "materialized": materialized, "outcome": outcome}

    def confirm_ensure(self, kind, count, now=None):
        """Materialize pending starting records for accepted creates.
        Internal API: the legacy alias raises, never remaps."""
        require_canonical_kind(kind)
        now = self.clock() if now is None else now
        made = []
        for _ in range(max(0, count)):
            self._seq += 1
            record = {"id": "pending-%s-%d" % (kind, self._seq),
                      "role": kind, "state": "starting", "since": now}
            self._pending.append(record)
            made.append(dict(record))
        return made

    def record_result(self, kind, success, error_code=None, now=None):
        """Book a create outcome; failure drops the oldest pending
        record of that kind (it will never become a lease) and arms
        backoff.  Success keeps pending until the lease appears."""
        now = self.clock() if now is None else now
        outcome = self.budget.record_result(kind, success,
                                            error_code=error_code, now=now)
        if not success:
            for i, p in enumerate(self._pending):
                if p["role"] == kind:
                    outcome["pending_dropped"] = self._pending.pop(i)["id"]
                    break
        return outcome

    # -- persistence -------------------------------------------------------
    def export_state(self):
        return {"version": 1, "seq": self._seq,
                "pending": [dict(p) for p in self._pending],
                "budget": self.budget.export_state()}

    def import_state(self, state, now=None):
        if not isinstance(state, dict) or state.get("version") != 1:
            raise ValueError("adapter state: expected version=1 object")
        pending = state.get("pending")
        if not isinstance(pending, list):
            raise ValueError("adapter state: pending malformed")
        migrated = []
        for p in pending:
            # Entry migration: legacy pending role -> session;
            # the id is an opaque handle and is preserved
            # verbatim (renaming it would double-count the create).
            role = normalize_kind(p.get("role")) \
                if isinstance(p, dict) else None
            if role is None or not p.get("id") \
                    or not isinstance(p.get("since"), (int, float)) \
                    or isinstance(p.get("since"), bool):
                raise ValueError("adapter state: pending malformed")
            migrated.append({"id": p["id"], "role": role,
                             "state": "starting",
                             "since": float(p["since"])})
        self.budget.import_state(state.get("budget"), now=now)
        self._pending = migrated
        self._seq = int(state.get("seq", len(pending)))
        return self


def _load_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def _save_state(path, state):
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".rotation-state-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, path)  # atomic: no torn state on crash
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="rotation tick plan: desired分账 + shared create "
                    "budget + backoff (plan-only; dispatch stays in "
                    "rotation_controller)")
    parser.add_argument("snapshot", help="snapshot JSON ('-' = stdin)")
    parser.add_argument("--state", default=None,
                        help="persist budget/backoff/pending state JSON")
    parser.add_argument("--dry-run", action="store_true",
                        help="preview only: reserve no budget, write no state")
    parser.add_argument("--now-ts", type=float, default=None)
    parser.add_argument("--max-creates-per-window", type=int, default=6)
    parser.add_argument("--window-s", type=float, default=600)
    args = parser.parse_args(argv)
    now = args.now_ts if args.now_ts is not None else time.time()
    adapter = RotationTickAdapter(
        budget=SharedCreateBudget(
            max_creates_per_window=args.max_creates_per_window,
            window_s=args.window_s, clock=lambda: now),
        clock=lambda: now)
    try:
        if args.state and os.path.exists(args.state):
            adapter.import_state(_load_json(args.state), now=now)
        snapshot = json.load(sys.stdin) if args.snapshot == "-" \
            else _load_json(args.snapshot)
    except (OSError, ValueError) as exc:
        print(json.dumps({"status": "unknown", "decision": "UNKNOWN",
                          "actions": [], "reasons": [str(exc)]},
                         ensure_ascii=False, indent=2))
        return 2
    plan = adapter.tick(snapshot, now=now, dry_run=args.dry_run)
    if args.state and not args.dry_run:
        _save_state(args.state, adapter.export_state())
    print(json.dumps(plan, ensure_ascii=False, indent=2))
    return 0 if plan["status"] == "ok" else 2


if __name__ == "__main__":
    raise SystemExit(main())
