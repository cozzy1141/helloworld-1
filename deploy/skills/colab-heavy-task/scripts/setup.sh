#!/usr/bin/env bash
# Ensure the Colab runtime has the ACP adapters and the /home/collin/bridge
# symlink. Run this before using custom:claude-remote / custom:pi-remote or the
# install.sh --colab path.
set -euo pipefail

BRIDGE="${BRIDGE_BIN:-/home/collin/.local/bin/bridge}"
command -v "$BRIDGE" >/dev/null 2>&1 || { echo "bridge not found: $BRIDGE" >&2; exit 2; }

if ! "$BRIDGE" sched colab 2>/dev/null | grep -q 'admit: *true'; then
  echo "Colab lease is not active. Start/renew the Colab runtime first (bridge sched colab)." >&2
  exit 2
fi

"$BRIDGE" exec -backend colab -cwd /work -timeout 900 -- /bin/sh -lc '
set -e
if [ ! -x /work/acp-bun/claude-agent-acp ]; then
  echo "installing claude-agent-acp (Bun) ..."
  curl -sSL --fail --retry 2 -o /work/acp-bun.tar.gz \
    https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v0.109.1/claude-agent-acp-linux-x64.tar.gz
  sha256sum /work/acp-bun.tar.gz
  mkdir -p /work/acp-bun
  tar xzf /work/acp-bun.tar.gz -C /work/acp-bun
  chmod +x /work/acp-bun/claude-agent-acp /work/acp-bun/claude
fi
if [ ! -x /work/pi-acpinator ]; then
  echo "installing pi-acpinator ..."
  curl -sSL --fail --retry 2 -o /work/pi-acpinator \
    https://github.com/ahmadaccino/pi-acpinator/releases/download/v0.1.0/pi-acpinator-linux-x64
  chmod +x /work/pi-acpinator
fi
mkdir -p /home/collin
ln -sfn /work/bridge /home/collin/bridge
ls -lh /work/acp-bun/claude-agent-acp /work/acp-bun/claude /work/pi-acpinator
'
