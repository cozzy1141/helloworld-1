package c7

import "testing"

// B3: bounded overlay — carryover stall, judged cap, terminal immunity.
func TestV2OverlayCarryoverExpiry(t *testing.T) {
	r := OverlayRow{State: "running", Owner: "owner-a", EvidenceHash: "h1", LastHash: "h1", IssueState: "unverified"}
	for i := 0; i < 3; i++ {
		r, _ = TickOverlay(r)
	}
	if r.State != "ready" || r.Owner != "" {
		t.Fatalf("stall>=3 running -> ready owner cleared: %+v", r)
	}
	if r.JudgedRounds != 0 {
		t.Fatalf("carryover must not count judged rounds: %+v", r)
	}
}

func TestV2OverlayJudgedCapAndKill(t *testing.T) {
	r := OverlayRow{State: "running", Owner: "owner-a", IssueState: "unverified"}
	for i, h := range []string{"h1", "h2", "h3"} {
		r.EvidenceHash = h
		r, _ = TickOverlay(r)
		_ = i
	}
	if r.State != "ready" || r.IssueState != "unverified" {
		t.Fatalf("judged>=3 forces unverified downgrade, no fourth state: %+v", r)
	}
	r = OverlayRow{State: "ready", EvidenceHash: "h1", LastHash: "h1", IssueState: "unverified"}
	for i := 0; i < 3; i++ {
		r, _ = TickOverlay(r)
	}
	if r.State != "cancelled" {
		t.Fatalf("ready stall>=3 killed: %+v", r)
	}
	r = OverlayRow{State: "done", EvidenceHash: "h1", LastHash: "h1", IssueState: "deliverable"}
	for i := 0; i < 5; i++ {
		r, _ = TickOverlay(r)
	}
	if r.State != "done" {
		t.Fatalf("terminal rows never expire: %+v", r)
	}
}
