#!/usr/bin/env bash
# Task tracking integration S0 fail-first acceptance wrapper.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
CMD=(python3 "$HERE/acceptance.py")
if [[ -n "${BRIDGE_BIN:-}" ]]; then
  CMD+=(--bin "$BRIDGE_BIN")
fi
if [[ -n "${ACP_REMOTE_BIN:-}" ]]; then
  CMD+=(--acp-bin "$ACP_REMOTE_BIN")
fi
exec "${CMD[@]}" "$@"
