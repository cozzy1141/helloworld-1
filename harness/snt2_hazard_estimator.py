#!/usr/bin/env python3
"""SNT-2 interval-censored competing-risk hazard estimator.

This module is an independent H1 parameter producer.  It consumes the SNT-1
lease-record contract, fits provider x idle/busy segment hazards, and writes
versioned parameter JSON.  It never mutates production dispatch parameters.

The implementation is intentionally stdlib-only so the estimator can run in
the harness and in an offline review environment.
"""
from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

SEGMENT_EDGES_MIN = (2.0, 5.0, 10.0, 15.0, 30.0, 60.0, 120.0, 240.0, 720.0)
SEGMENT_LABELS = ("0-2", "2-5", "5-10", "10-15", "15-30", "30-60", "60-120", "120-240", "240-720")
CAUSES = ("platform_cap", "recycled_1006", "quota_reject", "executor_crash", "manual", "unknown")
ZERO_DEATH_UPPER_BOUND = 3.0


@dataclass(frozen=True)
class LeaseRecord:
    """Normalized SNT-1 lease record; timestamps are Unix seconds."""
    lease_id: str
    provider: str
    account: str
    t_allocate: float
    t_register: float | None
    last_alive_probe: float | None
    first_dead_probe: float | None
    death_cause: str
    state_timeline: tuple[dict[str, Any], ...] = ()
    starts_24h_at_alloc: float = 0.0
    quota_tier: str = ""
    successor: dict[str, Any] | None = None
    sessions: tuple[dict[str, Any], ...] = ()


@dataclass(frozen=True)
class EstimateResult:
    """Versioned output plus an itemized diff against the previous version."""
    parameters: dict[str, Any]
    diff: list[dict[str, Any]]


def parse_record(row: dict[str, Any]) -> LeaseRecord:
    """Parse one SNT-1 JSON object; validation is completed during fitting."""
    return LeaseRecord(
        lease_id=str(row.get("lease_id", "")),
        provider=str(row.get("provider", "")),
        account=str(row.get("account", "")),
        t_allocate=float(row["t_allocate"]),
        t_register=None if row.get("t_register") is None else float(row["t_register"]),
        last_alive_probe=None if row.get("last_alive_probe") is None else float(row["last_alive_probe"]),
        first_dead_probe=None if row.get("first_dead_probe") is None else float(row["first_dead_probe"]),
        death_cause=str(row.get("death_cause", "unknown")),
        state_timeline=tuple(row.get("state_timeline") or ()),
        starts_24h_at_alloc=float(row.get("starts_24h_at_alloc", 0.0)),
        quota_tier=str(row.get("quota_tier", "")),
        successor=row.get("successor"),
        sessions=tuple(row.get("sessions") or ()),
    )


def load_jsonl(path: str | Path) -> list[LeaseRecord]:
    """Load newline-delimited SNT-1 records."""
    out: list[LeaseRecord] = []
    with Path(path).open(encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                out.append(parse_record(json.loads(line)))
    return out


def estimate_records(records: Iterable[LeaseRecord], **_: Any) -> EstimateResult:
    """Fit SNT-2 parameters (implemented in the next checkpoint)."""
    raise NotImplementedError("SNT-2 estimator implementation pending")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--survival-jsonl", nargs="+", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--diff-out", required=True)
    parser.parse_args(argv)
    raise SystemExit("estimator skeleton: implementation pending")


if __name__ == "__main__":
    raise SystemExit(main())
