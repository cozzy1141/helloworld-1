#!/usr/bin/env python3
"""Deterministic SNT-2 lease-record generator skeleton for estimator tests."""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path
from typing import Any


def generate_records(*, seed: int = 20261204, n: int = 100) -> list[dict[str, Any]]:
    """Return placeholder records using the SNT-1 schema."""
    rng = random.Random(seed)
    now = 1_796_000_000.0
    return [
        {
            "lease_id": f"synthetic-{i}",
            "provider": "colab",
            "account": f"acct-{i % 5}",
            "generation": 1,
            "t_allocate": now - rng.uniform(0, 86400),
            "t_register": now - rng.uniform(0, 86400),
            "queue_s": 1.0,
            "t_kernel_start": None,
            "setup_s": 1.0,
            "state_timeline": [],
            "starts_24h_at_alloc": 1,
            "quota_tier": "synthetic",
            "last_alive_probe": now - 120,
            "first_dead_probe": None,
            "death_cause": "unknown",
            "successor": None,
            "sessions": [],
        }
        for i in range(n)
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True)
    parser.add_argument("--seed", type=int, default=20261204)
    parser.add_argument("--n", type=int, default=100)
    args = parser.parse_args(argv)
    target = Path(args.out)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", encoding="utf-8") as fh:
        for row in generate_records(seed=args.seed, n=args.n):
            fh.write(json.dumps(row) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
