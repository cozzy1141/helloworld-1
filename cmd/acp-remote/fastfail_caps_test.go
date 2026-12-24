package main

import (
	"testing"
	"time"
)

// CAPS-ZERO-20261224: saturated/empty candidate sets must not burn the
// full 10m queue budget.
func TestFastFailWait(t *testing.T) {
	for _, rej := range []string{
		"kaggle: saturated 2/2 sessions",
		"colab: relay 503（后端空载）",
		"kaggle: cooldown",
	} {
		if got := fastFailWait(rej); got != 60*time.Second {
			t.Fatalf("fastFailWait(%q)=%v want 60s", rej, got)
		}
	}
	if got := fastFailWait(""); got != 0 {
		t.Fatalf("empty rejected fastFail=%v want 0", got)
	}
	t.Setenv("BRIDGE_DISPATCH_FASTFAIL", "off")
	if got := fastFailWait("saturated 2/2"); got != 0 {
		t.Fatalf("off fastFail=%v want 0", got)
	}
}
