#!/usr/bin/env python3
"""new8221 deploy precheck: traffic 10G/day + disk df<=70% hard limits.

Usage: precheck.py --traffic-used-bytes N --df-used-pct N --df-avail-gb N [--pull-mb N]
Exit 0 GO, 1 NO-GO. Pure arithmetic, no host access (caller supplies readings).
"""
import argparse
import sys

DAY_LIMIT = 10 * 1024**3


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--traffic-used-bytes", type=int, required=True)
    ap.add_argument("--df-used-pct", type=float, required=True)
    ap.add_argument("--df-avail-gb", type=float, required=True)
    ap.add_argument("--pull-mb", type=float, default=0)
    a = ap.parse_args()
    after = a.traffic_used_bytes + int(a.pull_mb * 1024**2)
    pct = after / DAY_LIMIT * 100
    reasons = []
    if pct >= 90:
        reasons.append(f"traffic after pull {pct:.1f}% >= 90% stop non-essential pull")
    if a.df_used_pct > 70:
        reasons.append(f"df {a.df_used_pct}% > 70%")
    if a.df_avail_gb < 12:
        reasons.append(f"avail {a.df_avail_gb}G < 12G")
    level = "warn70" if pct >= 70 else "ok"
    print(f"traffic_after={after}B {pct:.2f}% level={level} "
          f"remaining={DAY_LIMIT - after}B df={a.df_used_pct}% avail={a.df_avail_gb}G")
    if reasons:
        print("NO-GO: " + "; ".join(reasons))
        return 1
    print("GO")
    return 0


if __name__ == "__main__":
    sys.exit(main())
