#!/usr/bin/env python3
"""部署预算门: 新端日流量<=10GB, 磁盘df<=70% (2026-12-28 用户令).
拉镜像前算: 当日已用+镜像大小不得破限, 破限 fail-closed 不部署.
"""
import argparse
import json
import sys

TRAFFIC_LIMIT_GB = 10.0
DISK_LIMIT_PCT = 70.0


def check(traffic_gb, image_gb, disk_used_pct):
    reasons = []
    if traffic_gb + image_gb > TRAFFIC_LIMIT_GB:
        reasons.append(f"traffic {traffic_gb}+{image_gb}GB > {TRAFFIC_LIMIT_GB}GB/day")
    if disk_used_pct > DISK_LIMIT_PCT:
        reasons.append(f"disk df {disk_used_pct}% > {DISK_LIMIT_PCT}%")
    return {"ok": not reasons, "reasons": reasons,
            "traffic_gb": traffic_gb, "image_gb": image_gb,
            "disk_used_pct": disk_used_pct}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--traffic-gb", type=float, required=True)
    ap.add_argument("--image-gb", type=float, required=True)
    ap.add_argument("--disk-used-pct", type=float, required=True)
    a = ap.parse_args(argv)
    out = check(a.traffic_gb, a.image_gb, a.disk_used_pct)
    print(json.dumps(out, ensure_ascii=False))
    return 0 if out["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
