package main

import (
	"context"
	"fmt"
	"os"
	"strings"
)

// Traffic-SLO dispatch gate (§1.2): BRIDGE_TRAFFIC_SLO_GATE=on refuses
// new dispatch when a rate alert is open. Default off: allow.
// Alert source wiring is pending; when on but no alert source is
// configured, fail closed only if BRIDGE_TRAFFIC_SLO_GATE=strict.
func checkTrafficSLOGate(ctx context.Context, unifiedDB, dispatchID string) error {
	mode := strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_TRAFFIC_SLO_GATE")))
	if mode == "" || mode == "off" {
		return nil
	}
	if mode == "strict" {
		return fmt.Errorf("traffic SLO gate strict: alert source not wired (dispatch %s)", dispatchID)
	}
	// on: no alert source wired yet, allow but surface via stderr.
	fmt.Fprintf(os.Stderr, "traffic SLO gate on: alert source not wired, allowing dispatch %s\n", dispatchID)
	return nil
}

func trafficSLOGateExit(err error, jsonOut bool) int {
	if jsonOut {
		fmt.Printf("{\"ok\":false,\"error\":%q}\n", err.Error())
	} else {
		fmt.Fprintln(os.Stderr, err)
	}
	return 3
}
