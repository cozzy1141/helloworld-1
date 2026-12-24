#!/usr/bin/env python3
"""Traffic SLO stop-dispatch gate (PLAN §0:13, pure decision logic).

Standing thresholds (MEMORY): eth sustained >= 5 MiB/min OR broker 60m
>= 1 MB -> stop multiplying / stop dispatch; recovery when back under.
Monthly forecast over quota -> alert only, never stop.

Input JSON (stdin or decide(payload)):
  eth_mib_per_min    window samples, sustained = window mean
  broker_60m_bytes   broker bytes in trailing 60 minutes
  month_bytes        month-to-date bytes
  month_quota_bytes  monthly quota
  days_elapsed       days elapsed in month (>0)
  days_in_month      days in month
  attribution        optional dict, passed through into the log row

Output: one decision-log JSON row {ts, inputs, thresholds, decision,
reason, attribution}; rc allow=0, stop_dispatch=1, alert=2, unknown=3.
Missing/None samples are UNKNOWN (rc=3), never filled with 0, never allow.
Stop beats alert. Wiring into bridge dispatch is the main session's job;
this module only decides.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone

ETH_LIMIT_MIB_PER_MIN = 5.0
BROKER_60M_LIMIT_BYTES = 1_000_000

RC = {"allow": 0, "stop_dispatch": 1, "alert": 2, "unknown": 3}
REQUIRED = (
    "eth_mib_per_min",
    "broker_60m_bytes",
    "month_bytes",
    "month_quota_bytes",
    "days_elapsed",
    "days_in_month",
)


def decide(payload: dict) -> tuple[dict, int]:
    row = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "inputs": payload,
        "thresholds": {
            "eth_mib_per_min": ETH_LIMIT_MIB_PER_MIN,
            "broker_60m_bytes": BROKER_60M_LIMIT_BYTES,
        },
        "attribution": payload.get("attribution"),
    }

    missing = [k for k in REQUIRED if payload.get(k) is None]
    eth = payload.get("eth_mib_per_min")
    if not missing and (not isinstance(eth, list) or not eth):
        missing.append("eth_mib_per_min(empty)")
    if missing:
        row.update(decision="unknown", reason=f"missing samples: {','.join(missing)}")
        return row, RC["unknown"]

    eth_sustained = sum(eth) / len(eth)
    row["eth_sustained_mib_per_min"] = eth_sustained
    broker = payload["broker_60m_bytes"]

    if eth_sustained >= ETH_LIMIT_MIB_PER_MIN:
        row.update(
            decision="stop_dispatch",
            reason=f"eth sustained {eth_sustained:.2f}MiB/min >= {ETH_LIMIT_MIB_PER_MIN}",
        )
        return row, RC["stop_dispatch"]
    if broker >= BROKER_60M_LIMIT_BYTES:
        row.update(
            decision="stop_dispatch",
            reason=f"broker 60m {broker}B >= {BROKER_60M_LIMIT_BYTES}B",
        )
        return row, RC["stop_dispatch"]

    days_elapsed = payload["days_elapsed"]
    if days_elapsed > 0:
        forecast = payload["month_bytes"] / days_elapsed * payload["days_in_month"]
        row["month_forecast_bytes"] = forecast
        if forecast > payload["month_quota_bytes"]:
            row.update(
                decision="alert",
                reason=(
                    f"month forecast {forecast:.0f}B > quota "
                    f"{payload['month_quota_bytes']}B (alert only, no stop)"
                ),
            )
            return row, RC["alert"]

    row.update(decision="allow", reason="eth and broker under lines, forecast in quota")
    return row, RC["allow"]


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError) as exc:
        row, rc = decide({})
        row["reason"] = f"unparseable input: {exc}"
        print(json.dumps(row, ensure_ascii=False))
        return rc
    row, rc = decide(payload)
    print(json.dumps(row, ensure_ascii=False))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
