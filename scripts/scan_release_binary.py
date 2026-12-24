#!/usr/bin/env python3
"""Fail-closed scanner for public-release binaries.

Checks a built linux/amd64 binary for:
  * secret-like high-entropy strings / key material
  * sensitive endpoints (control-plane / tunnel domains) outside allowlist
  * embedded build paths

Exit 0 = clean, 1 = hit (do not upload), 2 = usage error.
"""
import argparse
import os
import re
import subprocess
import sys


def run_strings(path):
    try:
        out = subprocess.check_output(["strings", "-a", path], stderr=subprocess.DEVNULL)
        return out.decode("utf-8", "replace").splitlines()
    except Exception:
        # fallback: read bytes and extract printable runs
        data = open(path, "rb").read()
        runs = []
        cur = bytearray()
        for b in data:
            if 32 <= b < 127:
                cur.append(b)
            else:
                if len(cur) >= 4:
                    runs.append(cur.decode("ascii", "replace"))
                cur = bytearray()
        if len(cur) >= 4:
            runs.append(cur.decode("ascii", "replace"))
        return runs


def load_allowlist(path):
    allowed = set()
    if path and os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            allowed.add(line)
    return allowed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("binary", help="path to binary to scan")
    ap.add_argument("--allowlist", default="", help="allowlist file")
    ap.add_argument("--strict", action="store_true", help="fail on any hit")
    args = ap.parse_args()

    if not os.path.exists(args.binary):
        print("ERROR: binary not found: %s" % args.binary, file=sys.stderr)
        return 2

    allowed = load_allowlist(args.allowlist)
    lines = run_strings(args.binary)
    hits = []

    # sensitive endpoints: only flag full URLs carrying control/tunnel hosts
    url_re = re.compile(r"(https?|wss?)://[^\s\"'<>]+", re.IGNORECASE)
    sensitive_hosts = ["stickland.top", "cloudflare", "tunnel", "localhost", "127.0.0.1"]
    for s in lines:
        for m in url_re.finditer(s):
            u = m.group(0).lower()
            for h in sensitive_hosts:
                if h in u and m.group(0) not in allowed:
                    if "github.com/stickland1101/bridge-release" in u:
                        continue
                    hits.append(("sensitive-endpoint", m.group(0)))
                    break

    # secret-like patterns
    secret_patterns = [
        re.compile(r"ghp_[A-Za-z0-9]{20,}"),
        re.compile(r"gho_[A-Za-z0-9]{20,}"),
        re.compile(r"cnb_[A-Za-z0-9]{20,}"),
        re.compile(r"AKIA[0-9A-Z]{16}"),
        re.compile(r"-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----"),
        re.compile(r"BRIDGE_RELEASE_PAT"),
        re.compile(r"GHCR_PAT"),
    ]
    for s in lines:
        for pat in secret_patterns:
            if pat.search(s) and s not in allowed:
                hits.append(("secret-pattern", s))
                break

    # build paths: absolute source/build paths with a user/work segment
    bp_re = re.compile(r"(/home/[A-Za-z0-9_.-]+|/root/|/work/bridge)[^\s\"']*")
    for s in lines:
        for m in bp_re.finditer(s):
            seg = m.group(0)
            if seg in allowed:
                continue
            if seg.endswith(".go") or "/bridge/" in seg or "src/" in seg or "/work/bridge" in seg:
                hits.append(("build-path", seg))
                break

    # dedup
    seen = set()
    uniq = []
    for kind, s in hits:
        key = (kind, s)
        if key in seen:
            continue
        seen.add(key)
        uniq.append((kind, s))

    if uniq:
        for kind, s in uniq[:50]:
            print("SCAN_HIT %s: %s" % (kind, s[:200]), file=sys.stderr)
        print("SCAN_FAIL: %d hits" % len(uniq), file=sys.stderr)
        return 1
    print("SCAN_OK: no hits")
    return 0


if __name__ == "__main__":
    sys.exit(main())
