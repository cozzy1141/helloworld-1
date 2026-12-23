#!/usr/bin/env python3
"""Compare a keeper/ledger MAX deadline with the live broker's MAX truth.

The credential plane has three places that can claim a MAX time:

* the broker capability itself (authoritative, read-only ``/v1/capability/self``);
* an env file written at bootstrap/renew (a snapshot, may be stale);
* a keeper ledger (a decision input, may be older than the current lease).

This script reads the live broker with the lane's own capability and reports
only key names and timestamps.  It never prints the token, the URL userinfo or
a response body.  Exit codes are deliberately fail-closed:

  0  PASS     broker MAX matches the expected MAX and renewal evidence exists
  1  FAIL     broker MAX differs from the expected MAX
  2  UNKNOWN  broker MAX matches (or was not asserted) but no renewal evidence
  3  SKIPPED  explicit escape switch (BRIDGE_CRED_MAX_ACCEPTANCE=off)

``--allow-no-renewal-evidence`` turns case 2 into 0 for a pre-expiry checklist
run where ``renew_count=0`` is expected (a brand-new capability).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

DEFAULT_TIMEOUT = 15.0
EXIT_PASS, EXIT_FAIL, EXIT_UNKNOWN, EXIT_SKIPPED = 0, 1, 2, 3


def parse_ts(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        # Decisions are second-granular; a broker nanosecond fraction must not
        # read as a different deadline from the second-granular env snapshot.
        return datetime.fromisoformat(raw.strip().replace("Z", "+00:00")).astimezone(timezone.utc).replace(microsecond=0)
    except ValueError:
        return None


def fmt(ts: datetime | None) -> str:
    return "missing" if ts is None else ts.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_env_file(path: str) -> dict[str, str]:
    out: dict[str, str] = {}
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            out[key.strip()] = value.strip().strip('"').strip("'")
    return out


def broker_self(url: str, token: str, timeout: float) -> dict:
    req = urllib.request.Request(
        url.rstrip("/") + "/v1/capability/self",
        headers={"Authorization": "Bearer " + token, "Accept": "application/json"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - lane broker URL
            body = resp.read(1 << 20)
    except urllib.error.HTTPError as exc:
        # The status is safe; the body may contain a broker hint, never echo it.
        raise SystemExit(f"BROKER-SELF-FAIL http_status={exc.code}") from None
    except (urllib.error.URLError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise SystemExit(f"BROKER-SELF-FAIL transport={type(reason).__name__}") from None
    try:
        return json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise SystemExit("BROKER-SELF-FAIL body=not-json") from None


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--expected-max", help="keeper/ledger MAX deadline (RFC3339)")
    ap.add_argument("--broker-url", help="broker base URL (default: BRIDGE_CRED_URL)")
    ap.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    ap.add_argument("--compare-env-file", help="env snapshot whose MAX_EXPIRES is compared (key names only)")
    ap.add_argument("--allow-no-renewal-evidence", action="store_true")
    args = ap.parse_args(argv)

    if os.environ.get("BRIDGE_CRED_MAX_ACCEPTANCE", "").strip().lower() in {"0", "off", "false", "no"}:
        print("CRED-MAX-ACCEPTANCE SKIPPED escape=BRIDGE_CRED_MAX_ACCEPTANCE")
        return EXIT_SKIPPED

    url = (args.broker_url or os.environ.get("BRIDGE_CRED_URL", "")).strip()
    token = os.environ.get("BRIDGE_CRED_TOKEN", "").strip()
    if not url or not token:
        print("CRED-MAX-ACCEPTANCE UNKNOWN missing=BRIDGE_CRED_URL,BRIDGE_CRED_TOKEN")
        return EXIT_UNKNOWN

    data = broker_self(url, token, args.timeout)
    broker_max = parse_ts(data.get("max_expires_at"))
    broker_exp = parse_ts(data.get("expires_at"))
    renew_count = data.get("renew_count")
    print(f"BROKER-MAX max_expires={fmt(broker_max)} expires={fmt(broker_exp)} renew_count={renew_count}")

    if args.compare_env_file:
        snap = read_env_file(args.compare_env_file)
        snap_max = parse_ts(snap.get("MAX_EXPIRES") or snap.get("BRIDGE_CRED_MAX_EXPIRES"))
        snap_exp = parse_ts(snap.get("EXPIRES") or snap.get("BRIDGE_CRED_EXPIRES"))
        print(f"ENV-SNAPSHOT max_expires={fmt(snap_max)} expires={fmt(snap_exp)}")
        if snap_max and broker_max and snap_max != broker_max:
            print("ENV-SNAPSHOT-DRIFT max differs from broker (snapshot is stale)")

    expected = parse_ts(args.expected_max)
    if args.expected_max and expected is None:
        print(f"CRED-MAX-ACCEPTANCE FAIL expected_max=unparseable value={args.expected_max!r}")
        return EXIT_FAIL
    if expected is not None:
        print(f"EXPECTED-MAX max_expires={fmt(expected)}")
        if broker_max != expected:
            print("CRED-MAX-ACCEPTANCE FAIL max_mismatch")
            return EXIT_FAIL

    if renew_count is None:
        print("CRED-MAX-ACCEPTANCE UNKNOWN renew_count=missing")
        return EXIT_UNKNOWN
    if int(renew_count) <= 0 and not args.allow_no_renewal_evidence:
        print("CRED-MAX-ACCEPTANCE UNKNOWN renewal_evidence=none renew_count=0")
        return EXIT_UNKNOWN

    print("CRED-MAX-ACCEPTANCE PASS")
    return EXIT_PASS


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
