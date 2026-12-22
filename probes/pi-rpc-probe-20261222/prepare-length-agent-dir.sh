#!/usr/bin/env bash
# Recreate the temporary agent dir used only to construct stopReason=length.
# Copies local config (contains credentials) with 0600; prints no secret values.
set -euo pipefail
src="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
dst="${1:-/tmp/pi-probe-agent}"
mkdir -p "$dst"
cp "$src/models.json" "$src/auth.json" "$src/settings.json" "$dst"/
chmod 600 "$dst"/*
jq '(.providers.gptload.models[] | select(.id=="gemini-3.5-flash-lite") | .maxTokens) = 48' \
  "$dst/models.json" > "$dst/models.tmp"
mv "$dst/models.tmp" "$dst/models.json"
echo "prepared $dst (maxTokens=48 for gemini-3.5-flash-lite)"
