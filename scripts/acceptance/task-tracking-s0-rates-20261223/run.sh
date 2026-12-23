#!/usr/bin/env bash
# Task-tracking S0 three-rate probe wrapper (orphan / skip-no-followup / spawn-failure).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
CMD=(python3 "$HERE/three_rates.py")
if [[ -n "${BRIDGE_BIN:-}" ]]; then
  CMD+=(--bin "$BRIDGE_BIN")
fi
exec "${CMD[@]}" "$@"
