package taskshadow

import (
	"testing"
	"time"
)

func TestShadowRegistryGateAndExpiry(t *testing.T) {
	now := time.Date(2026, 12, 28, 18, 0, 0, 0, time.UTC)
	entries := []ShadowEntry{
		{Name: "caller", SampleThreshold: 20, Samples: 20, FalseBlock: 0, Deadline: now.Add(time.Hour), Verdict: "shadow"},
		{Name: "trunk", SampleThreshold: 20, Samples: 3, FalseBlock: 0, Deadline: now.Add(-time.Hour), Verdict: "shadow"},
	}
	if !CanEnforce(entries[0]) {
		t.Fatal("samples>=20 false-block=0 must enforce")
	}
	if CanEnforce(ShadowEntry{SampleThreshold: 20, Samples: 19}) || CanEnforce(ShadowEntry{SampleThreshold: 20, Samples: 25, FalseBlock: 1}) {
		t.Fatal("below gate or false-block>0 must not enforce")
	}
	fails := ValidateRegistry(entries, now)
	found := false
	for _, f := range fails {
		if f == "trunk: expired shadow undeleted" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expired undeleted not flagged: %v", fails)
	}
	if ExpiredShadowUndeleted(entries, now) != 1 {
		t.Fatal("expired count != 1")
	}
}
