# TRAFFIC-PUSH-ENV-20261224
marker: TRAFFIC-PUSH-ENV-DONE
base: beta 7a9e16fa (caps-zero merged)
- shim autopush: BRIDGE_WORKSPACE_PUSH_MODE=shadow/off now suppresses (was legacy flag only); suppressed push keeps backend usable (was ok=false fallback-local).
- env passthrough unified: BRIDGE_WORKSPACE_PUSH_INCREMENTAL + BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD added to spec injectPushEnv, serve EnvPassthrough, config constants.
- manifest: no DB table by design, JSON sidecar in $BRIDGE_STATE_DIR/workspace-push-manifests; keeper probe must check sidecar phase=shadow/done files, not bridge.db.
- zstd: relay-side switch only; enable = BRIDGE_RELAY_ZSTD in relay.env + restart relay + executor re-register + REGISTER OK zstd=true.
Tests: TestPushSuppressed PASS; internal/agents+config PASS; go vet PASS.
