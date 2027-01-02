package main

import (
	"testing"
	"time"
)

func TestActionsRelayProbeExactReport(t *testing.T) {
	want := "actions-relay-probe relay_checkpoint=ok relay_successor_dispatch=successor relay_watchdog_cancel=cancel_then_relay attempt3=blocked_escalate empty=blocked_escalate switch429=switch_account_successor ok=true"
	if got := actionsRelayProbeReport(time.Unix(1799000000, 0).UTC()); got != want {
		t.Fatalf("probe report:\n got %q\nwant %q", got, want)
	}
}
