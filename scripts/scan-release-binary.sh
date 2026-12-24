#!/usr/bin/env bash
set -euo pipefail
BIN="${1:-}"
ALLOWLIST="${2:-}"
if [ -z "$BIN" ]; then
  echo "usage: $0 <binary> [allowlist]" >&2
  exit 2
fi
if [ -z "$ALLOWLIST" ]; then
  ALLOWLIST="$(dirname "$0")/release-scan-allowlist.txt"
fi
python3 "$(dirname "$0")/scan_release_binary.py" "$BIN" --allowlist "$ALLOWLIST"
