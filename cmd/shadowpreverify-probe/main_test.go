package main

import (
	"testing"
	"time"
)

func TestRunAdmitsFreshGreenAndDeniesRedAndStale(t *testing.T) {
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	if d, code := run("c1", "abc", "green", 0, true, now.Add(-time.Hour), now); !d.Admit || code != 0 {
		t.Fatalf("fresh green: %+v code=%d", d, code)
	}
	if d, code := run("c1", "abc", "red", 1, true, now.Add(-time.Hour), now); d.Admit || code != 2 || d.Refresh {
		t.Fatalf("red: %+v code=%d", d, code)
	}
	if d, code := run("c1", "abc", "green", 0, true, now.Add(-49*time.Hour), now); d.Admit || code != 2 || !d.Refresh {
		t.Fatalf("stale: %+v code=%d", d, code)
	}
	if d, code := run("", "abc", "green", 0, true, now, now); d.Admit || code != 2 {
		t.Fatalf("missing candidate: %+v code=%d", d, code)
	}
}
