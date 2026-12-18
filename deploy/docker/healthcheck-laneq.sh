#!/bin/sh
# Compose healthcheck for the laneq owner container: both loopback listeners
# must answer /healthz (serve liveness + pause state, sink readiness).
set -eu

health_addr="${BRIDGE_LANE_HEALTH_LISTEN:-127.0.0.1:8790}"
sink_addr="${BRIDGE_LANE_SINK_LISTEN:-127.0.0.1:8791}"

curl -fsS --max-time 2 "http://${health_addr}/healthz" >/dev/null
curl -fsS --max-time 2 "http://${sink_addr}/healthz" >/dev/null
