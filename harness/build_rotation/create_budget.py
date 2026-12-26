#!/usr/bin/env python3
"""Shared create budget with per-kind ledger + exponential backoff.

One budget pool shared by build and session creates (a create burns
provider quota regardless of kind), but every attempt is booked to its
kind so the ledger can answer "who burned the budget".  Allocation
priority is session before build (session waterline cannot wait, build
work can queue); the caller passes deficits and gets back granted /
deferred per kind plus retry_after.

Rules:
  * Budget is consumed when an ensure is emitted (attempt), not on
    success -- a failed create still burned quota (anti-burn).  Success
    does not refund.
  * Window is a sliding window over attempt timestamps.
  * Backoff: per-kind fail streak, wait = min(cap, base * 2**(streak-1)).
    Scope "kind" (default): a build failure does not block session.
    Scope "shared": any kind's backoff blocks both (provider-wide
    failure mode).  Success clears only its own kind's streak.
  * Defaults follow SPEC (6 creates / 600s, backoff 30s -> 900s cap);
    max_creates_per_window=None means explicitly unlimited.  These are
    anti-burn gates with a named source, not capacity estimates.
  * State export/import (JSON-able dict) so rotation_controller can
    persist it across restarts; import validates and prunes expired.
"""
import time

from harness.kinds import (ALLOCATION_ORDER, KINDS, migrate_kind_section,
                           normalize_kind, require_canonical_kind)


class SharedCreateBudget:
    def __init__(self, max_creates_per_window=6, window_s=600,
                 backoff_base_s=30, backoff_cap_s=900,
                 backoff_scope="kind", clock=time.time):
        if max_creates_per_window is not None and (
                not isinstance(max_creates_per_window, int)
                or isinstance(max_creates_per_window, bool)
                or max_creates_per_window < 0):
            raise ValueError("max_creates_per_window must be int>=0 or None")
        if window_s <= 0 or backoff_base_s <= 0 or backoff_cap_s <= 0:
            raise ValueError("window/backoff values must be > 0")
        if backoff_scope not in ("kind", "shared"):
            raise ValueError("backoff_scope must be kind|shared")
        self.max_creates = max_creates_per_window
        self.window_s = window_s
        self.backoff_base_s = backoff_base_s
        self.backoff_cap_s = backoff_cap_s
        self.backoff_scope = backoff_scope
        self.clock = clock
        self._attempts = []  # [{ts, kind}] inside window, oldest first
        self._ledger = {k: {"attempts": 0, "succeeded": 0, "failed": 0,
                            "deferred": 0} for k in KINDS}
        self._fail_streak = {k: 0 for k in KINDS}
        self._backoff_until = {k: 0.0 for k in KINDS}

    # -- internals -------------------------------------------------------
    def _prune(self, now):
        self._attempts = [a for a in self._attempts
                          if now - a["ts"] < self.window_s]

    def _effective_backoff_until(self, kind):
        if self.backoff_scope == "shared":
            return max(self._backoff_until.values())
        return self._backoff_until[kind]

    # -- queries ---------------------------------------------------------
    def remaining(self, now=None):
        now = self.clock() if now is None else now
        self._prune(now)
        if self.max_creates is None:
            return None  # unlimited
        return max(0, self.max_creates - len(self._attempts))

    def backoff_remaining_s(self, kind, now=None):
        require_canonical_kind(kind)  # internal API: no alias remap
        now = self.clock() if now is None else now
        return max(0.0, self._effective_backoff_until(kind) - now)

    def ledger(self, now=None):
        now = self.clock() if now is None else now
        self._prune(now)
        in_window = {k: sum(1 for a in self._attempts if a["kind"] == k)
                     for k in KINDS}
        return {
            "window_s": self.window_s,
            "max_creates_per_window": self.max_creates,
            "used_in_window": len(self._attempts),
            "remaining_in_window": self.remaining(now),
            "by_kind": {
                k: dict(self._ledger[k],
                        in_window=in_window[k],
                        fail_streak=self._fail_streak[k],
                        backoff_remaining_s=round(
                            self.backoff_remaining_s(k, now), 3))
                for k in KINDS},
        }

    # -- allocation ------------------------------------------------------
    def allocate(self, deficits, now=None, reserve=True):
        """Grant creates for {kind: deficit} from the shared pool.

        Session is served first.  Unknown deficit keys (including
        the legacy alias) raise instead of being silently
        swallowed as a zero deficit.  Returns {kind: {granted, deferred,
        retry_after_s, blocked_by}} where blocked_by is None |
        "backoff" | "budget".  With reserve=True (default) granted
        creates immediately consume budget; reserve=False is a dry-run
        preview that books nothing (not even deferred counts).
        """
        if not isinstance(deficits, dict):
            raise ValueError("deficits must be a {kind: deficit} object")
        unknown = [k for k in deficits if k not in KINDS]
        if unknown:
            raise ValueError("unknown kind %r" % (unknown[0],))
        now = self.clock() if now is None else now
        self._prune(now)
        remaining = self.remaining(now)
        result = {}
        for kind in ALLOCATION_ORDER:
            want = deficits.get(kind, 0) or 0
            if want <= 0:
                result[kind] = {"granted": 0, "deferred": 0,
                                "retry_after_s": 0, "blocked_by": None}
                continue
            wait = self.backoff_remaining_s(kind, now)
            if wait > 0:
                granted, blocked = 0, "backoff"
                retry_after = wait
            elif remaining is not None and remaining <= 0:
                granted, blocked = 0, "budget"
                retry_after = self._budget_retry_after(now)
            else:
                granted = want if remaining is None \
                    else min(want, remaining)
                blocked = None if granted == want else "budget"
                retry_after = 0 if granted == want \
                    else self._budget_retry_after(now)
            deferred = want - granted
            if reserve:
                for _ in range(granted):
                    self._attempts.append({"ts": now, "kind": kind})
                    self._ledger[kind]["attempts"] += 1
                self._ledger[kind]["deferred"] += deferred
                if remaining is not None:
                    remaining -= granted
            result[kind] = {"granted": granted, "deferred": deferred,
                            "retry_after_s": round(retry_after, 3),
                            "blocked_by": blocked}
        return result

    def _budget_retry_after(self, now):
        if not self._attempts:
            return 0
        oldest = min(a["ts"] for a in self._attempts)
        return max(0.0, oldest + self.window_s - now)

    # -- outcomes --------------------------------------------------------
    def record_result(self, kind, success, error_code=None, now=None):
        """Book a create outcome.  Returns the kind's backoff wait (s)
        now in force (0 on success).  A failure without error_code still
        backs off; the missing code is flagged in the return dict."""
        require_canonical_kind(kind)
        now = self.clock() if now is None else now
        if success:
            self._ledger[kind]["succeeded"] += 1
            self._fail_streak[kind] = 0
            self._backoff_until[kind] = 0.0
            return {"kind": kind, "success": True, "backoff_s": 0,
                    "error_code_missing": False}
        self._ledger[kind]["failed"] += 1
        self._fail_streak[kind] += 1
        wait = min(self.backoff_cap_s,
                   self.backoff_base_s * 2 ** (self._fail_streak[kind] - 1))
        self._backoff_until[kind] = now + wait
        return {"kind": kind, "success": False, "backoff_s": wait,
                "fail_streak": self._fail_streak[kind],
                "error_code_missing": not error_code}

    # -- persistence -----------------------------------------------------
    def export_state(self):
        return {
            "version": 1,
            "attempts": [dict(a) for a in self._attempts],
            "ledger": {k: dict(v) for k, v in self._ledger.items()},
            "fail_streak": dict(self._fail_streak),
            "backoff_until": dict(self._backoff_until),
        }

    def import_state(self, state, now=None):
        """Import persisted state (version 1).  Old state keyed by
        the legacy kind alias migrates at this entry point:
        attempts rename + merge sorted by ts, ledger counts add,
        fail_streak / backoff_until take max (a streak is a
        consecutive-failure count; adding would inflate backoff).
        Legacy-only, session-only, and both-keys forms all import;
        export afterwards is canonical only.  Version stays 1 --
        the value-domain change is carried by migration, not by
        invalidating every persisted state."""
        now = self.clock() if now is None else now
        if not isinstance(state, dict) or state.get("version") != 1:
            raise ValueError("budget state: expected version=1 object")
        raw_attempts = state.get("attempts")
        if not isinstance(raw_attempts, list):
            raise ValueError("budget state: attempts malformed")
        attempts = []
        for a in raw_attempts:
            kind = normalize_kind(a.get("kind")) \
                if isinstance(a, dict) else None
            if kind is None or not isinstance(a.get("ts"), (int, float)) \
                    or isinstance(a.get("ts"), bool):
                raise ValueError("budget state: attempts malformed")
            attempts.append({"ts": float(a["ts"]), "kind": kind})
        attempts.sort(key=lambda a: a["ts"])

        def _ledger_entry(entry):
            if not isinstance(entry, dict):
                raise ValueError("budget state: ledger malformed")
            return {f: int(entry.get(f, 0))
                    for f in ("attempts", "succeeded", "failed",
                              "deferred")}

        try:
            ledger = migrate_kind_section(
                state.get("ledger"),
                lambda canon, legacy: {
                    f: _ledger_entry(canon)[f] + _ledger_entry(legacy)[f]
                    for f in ("attempts", "succeeded", "failed",
                              "deferred")})
            fail_streak = migrate_kind_section(
                state.get("fail_streak"),
                lambda canon, legacy: max(int(canon), int(legacy)))
            backoff_until = migrate_kind_section(
                state.get("backoff_until"),
                lambda canon, legacy: max(float(canon), float(legacy)))
            if any(k not in ledger or k not in fail_streak
                   or k not in backoff_until for k in KINDS):
                raise ValueError("budget state: section missing kind")
            new_ledger = {k: _ledger_entry(ledger[k]) for k in KINDS}
            new_streak = {k: int(fail_streak[k]) for k in KINDS}
            new_backoff = {k: float(backoff_until[k]) for k in KINDS}
        except (TypeError, ValueError) as exc:
            raise ValueError("budget state: malformed (%s)" % (exc,))
        self._attempts = attempts
        self._ledger = new_ledger
        self._fail_streak = new_streak
        self._backoff_until = new_backoff
        self._prune(now)
        return self
