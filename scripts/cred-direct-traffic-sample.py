#!/usr/bin/env python3
"""Sample control-plane eth0 byte counters for the cred direct-fetch canary.

Emits the exact evidence format consumed by
scripts/cred-direct-traffic-evidence.py:

    <ISO8601 UTC timestamp>
    <rx_bytes cumulative>
    <tx_bytes cumulative>

`rx_bytes` is the git downlink metric (GitHub -> control plane); `tx_bytes` is
recorded but is not the acceptance metric. Counters are written raw, so a
counter reset is preserved and the evaluator returns UNKNOWN instead of
silently normalizing it.

Usage:
  python3 scripts/cred-direct-traffic-sample.py --samples 10 --interval 60 \
      --out /tmp/eth0-canary.log
  python3 scripts/cred-direct-traffic-evidence.py /tmp/eth0-canary.log

Exit codes: 0 collection complete, 2 setup/read error.
"""
import argparse
import os
import sys
import time
from datetime import datetime, timezone


def utc_stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def counter_path(root, iface, name):
    return os.path.join(root, iface, "statistics", name)


def read_counter(path):
    with open(path, "r", encoding="ascii") as fh:
        return int(fh.read().strip())


def collect(root, iface, samples, interval, out, read=read_counter,
            now=utc_stamp, sleep=time.sleep):
    """Write samples+1 raw counter reads (samples intervals) to `out`."""
    rx_path = counter_path(root, iface, "rx_bytes")
    tx_path = counter_path(root, iface, "tx_bytes")
    previous = None
    for i in range(samples + 1):
        try:
            rx, tx = read(rx_path), read(tx_path)
        except (OSError, ValueError) as exc:
            print("cred-traffic-sample: cannot read %s/%s: %s" % (root, iface, exc),
                  file=sys.stderr)
            return 2
        if previous is not None and (rx < previous[0] or tx < previous[1]):
            print("cred-traffic-sample: counter reset at sample %d (raw values kept)" % i,
                  file=sys.stderr)
        out.write("%s\n%d\n%d\n" % (now(), rx, tx))
        out.flush()
        previous = (rx, tx)
        if i < samples:
            sleep(interval)
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--iface", default="eth0", help="interface name (default eth0)")
    p.add_argument("--sysfs-root", default="/sys/class/net",
                   help="net sysfs root (default /sys/class/net)")
    p.add_argument("--samples", type=int, default=10,
                   help="number of 60 s intervals to capture (default 10)")
    p.add_argument("--interval", type=float, default=60.0,
                   help="seconds between counter reads (default 60)")
    p.add_argument("--out", default="-", help="evidence log path (default stdout)")
    args = p.parse_args(argv)
    if args.samples < 1:
        p.error("--samples must be >= 1")
    if args.interval < 0:
        p.error("--interval must be >= 0")
    header = "# iface=%s interval_s=%g samples=%d sysfs_root=%s\n" % (
        args.iface, args.interval, args.samples, args.sysfs_root)
    if args.out == "-":
        sys.stdout.write(header)
        return collect(args.sysfs_root, args.iface, args.samples, args.interval,
                       sys.stdout)
    try:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(header)
            return collect(args.sysfs_root, args.iface, args.samples, args.interval, fh)
    except OSError as exc:
        print("cred-traffic-sample: cannot write %s: %s" % (args.out, exc),
              file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
