#!/usr/bin/env python3
"""Pool-collapse PARKED state machine (PLAN §0:36, pure logic).

A session hit by pool collapse must not go terminal: it parks with a
checkpoint, and when the pool recovers a successor is re-dispatched from
that checkpoint (no loss, no duplication). Epoch fencing rejects stale
checkpoints once a higher-epoch successor exists. A parked record past
its TTL never silently expires: it demands an explicit decision.

States: running -> parked -> resumed -> done
                 parked -> expired (explicit decision only)
                 running/resumed -> done
"""
from __future__ import annotations

CHECKPOINT_FIELDS = ("task_id", "epoch", "branch", "head", "progress")
TERMINAL = ("done", "expired")


class ParkError(Exception):
    pass


class FencingError(ParkError):
    pass


class DecisionRequired(ParkError):
    pass


def validate_checkpoint(ckpt: dict) -> None:
    if not isinstance(ckpt, dict):
        raise ParkError("checkpoint must be a dict")
    for f in CHECKPOINT_FIELDS:
        if ckpt.get(f) in (None, ""):
            raise ParkError(f"checkpoint missing required field: {f}")
    if not isinstance(ckpt["epoch"], int) or ckpt["epoch"] < 0:
        raise ParkError("checkpoint epoch must be a non-negative int")


class ParkedMachine:
    def __init__(self) -> None:
        self._state: dict[str, str] = {}
        self._ckpt: dict[str, dict] = {}
        self._parked_at: dict[str, float] = {}
        self._ttl: dict[str, float] = {}
        self._max_successor_epoch: dict[str, int] = {}

    def start(self, task_id: str) -> None:
        if task_id in self._state:
            raise ParkError(f"task already known: {task_id}")
        self._state[task_id] = "running"

    def state(self, task_id: str) -> str:
        return self._state[task_id]

    def is_terminal(self, task_id: str) -> bool:
        return self._state[task_id] in TERMINAL

    def park(self, ckpt: dict, parked_at: float = 0.0, ttl_s: float = 0.0) -> None:
        validate_checkpoint(ckpt)
        task_id = ckpt["task_id"]
        if self._state.get(task_id) not in ("running", "resumed"):
            raise ParkError(
                f"cannot park task in state {self._state.get(task_id)!r}: {task_id}")
        self._state[task_id] = "parked"
        self._ckpt[task_id] = dict(ckpt)
        self._parked_at[task_id] = parked_at
        self._ttl[task_id] = ttl_s

    def _successor(self, ckpt: dict) -> dict:
        task_id, epoch = ckpt["task_id"], ckpt["epoch"]
        seen = self._max_successor_epoch.get(task_id, -1)
        if epoch + 1 <= seen:
            raise FencingError(
                f"stale checkpoint epoch {epoch} for {task_id}: "
                f"successor epoch {seen} already dispatched")
        self._max_successor_epoch[task_id] = epoch + 1
        return {
            "task_id": task_id,
            "epoch": epoch + 1,
            "branch": ckpt["branch"],
            "head": ckpt["head"],
            "resume_point": ckpt["progress"],
            "successor_of_epoch": epoch,
        }

    def resume(self, task_id: str) -> dict:
        if self._state.get(task_id) != "parked":
            raise ParkError(f"cannot resume task in state {self._state.get(task_id)!r}")
        succ = self._successor(self._ckpt[task_id])
        self._state[task_id] = "resumed"
        return succ

    def resume_from(self, ckpt: dict) -> dict:
        """Re-dispatch from an external checkpoint copy (fencing applies)."""
        validate_checkpoint(ckpt)
        succ = self._successor(ckpt)
        self._state[ckpt["task_id"]] = "resumed"
        return succ

    def expire(self, task_id: str, now: float, decision: str | None = None) -> None:
        if self._state.get(task_id) != "parked":
            raise ParkError(f"cannot expire task in state {self._state.get(task_id)!r}")
        ttl = self._ttl.get(task_id, 0.0)
        overdue = ttl > 0 and now > self._parked_at[task_id] + ttl
        if overdue and decision is None:
            raise DecisionRequired(
                f"parked task {task_id} past TTL: explicit decision required "
                "(abandon|extend|resume), never silent terminal")
        if decision not in (None, "abandon"):
            raise ParkError(f"unsupported expire decision: {decision!r}")
        self._state[task_id] = "expired"

    def done(self, task_id: str) -> None:
        if self._state.get(task_id) in TERMINAL or task_id not in self._state:
            raise ParkError(f"cannot finish task in state {self._state.get(task_id)!r}")
        self._state[task_id] = "done"
