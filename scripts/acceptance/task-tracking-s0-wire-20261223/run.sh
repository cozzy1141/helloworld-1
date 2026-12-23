#!/usr/bin/env bash
# S0 three-rate wiring acceptance wrapper.
#   ./run.sh --self-test
#   ./run.sh --target
#   ./run.sh --db /path/to/bridge.db [--bin /path/to/bridge]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CMD=(python3 "$HERE/wire_rates.py")
if [[ -n "${BRIDGE_BIN:-}" ]]; then
  CMD+=(--bin "$BRIDGE_BIN")
fi
exec "${CMD[@]}" "$@"
