package lanequeue

import (
	"context"
	"strings"
	"testing"
	"time"
)

// 备票长存: no explicit queued deadline => deadline_ms=0, never expires
// while queued, still claimable after the old 45m default TTL.
func TestQueuedNoDeadlineSurvivesOldDefaultTTL(t *testing.T) {
	s, now := testStore(t, 10)
	ctx := context.Background()
	res, err := s.Enqueue(ctx, EnqueueRequest{DispatchID: "prep-1", AgentType: "pi", WorkingDir: "/work/x", Prompt: "prep"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Ticket.DeadlineMS != 0 {
		t.Fatalf("deadline_ms=%d want 0 (no queued expiry by default)", res.Ticket.DeadlineMS)
	}
	*now = now.Add(7 * 24 * time.Hour)
	if expired, err := s.Expire(ctx); err != nil || len(expired) != 0 {
		t.Fatalf("expire=%v err=%v want none", expired, err)
	}
	peek, err := s.PeekNext(ctx)
	if err != nil || peek == nil || peek.TicketID != res.Ticket.TicketID {
		t.Fatalf("peek=%+v err=%v", peek, err)
	}
	claimed, err := s.ClaimTicket(ctx, res.Ticket.TicketID)
	if err != nil || claimed == nil || claimed.State != StateGranted {
		t.Fatalf("claim=%+v err=%v", claimed, err)
	}
}

// Explicit queued deadline still expires; store DefaultTTL is opt-in.
func TestQueuedExplicitDeadlineStillExpires(t *testing.T) {
	s, now := testStore(t, 10)
	ctx := context.Background()
	res, err := s.Enqueue(ctx, EnqueueRequest{DispatchID: "exp-1", AgentType: "pi", WorkingDir: "/work/x", TTL: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	if res.Ticket.DeadlineMS == 0 {
		t.Fatal("explicit TTL must set deadline")
	}
	*now = now.Add(2 * time.Minute)
	expired, err := s.Expire(ctx)
	if err != nil || len(expired) != 1 {
		t.Fatalf("expired=%v err=%v want 1", expired, err)
	}
}

// Retry carries attempt diff metadata: failure_class recorded on requeue,
// preserved across claim, injected into dispatched prompt (not stored).
func TestRetryAttemptDiffMetadata(t *testing.T) {
	s, now := testStore(t, 10)
	ctx := context.Background()
	res, err := s.Enqueue(ctx, EnqueueRequest{DispatchID: "retry-1", AgentType: "pi", WorkingDir: "/work/x", Prompt: "do thing"})
	if err != nil {
		t.Fatal(err)
	}
	c1, err := s.ClaimTicket(ctx, res.Ticket.TicketID)
	if err != nil || c1 == nil {
		t.Fatalf("claim1 %+v %v", c1, err)
	}
	if got := DispatchPrompt(*c1, DefaultMaxAttempts); got != "do thing" {
		t.Fatalf("first attempt prompt mutated: %q", got)
	}
	if _, err := s.RequeueFenced(ctx, c1.TicketID, c1.Epoch, "attempt 1/5: backend rejected: no capacity", 0, false); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(time.Second)
	c2, err := s.ClaimTicket(ctx, res.Ticket.TicketID)
	if err != nil || c2 == nil {
		t.Fatalf("claim2 %+v %v", c2, err)
	}
	if c2.Attempts != 2 {
		t.Fatalf("attempts=%d want 2", c2.Attempts)
	}
	if c2.LastFailureClass != "rejected" {
		t.Fatalf("last_failure_class=%q want rejected", c2.LastFailureClass)
	}
	p := DispatchPrompt(*c2, DefaultMaxAttempts)
	for _, want := range []string{"do thing", "attempt 2/5", "failure_class=rejected", "no capacity"} {
		if !strings.Contains(p, want) {
			t.Fatalf("retry prompt missing %q: %q", want, p)
		}
	}
	if c2.Prompt != "do thing" {
		t.Fatalf("stored prompt mutated: %q", c2.Prompt)
	}
}

func TestClassifyFailureClass(t *testing.T) {
	cases := map[string]string{
		"unknown: boom":                 "unknown",
		"backend rejected: x":           "rejected",
		"dispatch not configured":       "not_configured",
		"ledger claim failed: disk":     "ledger",
		"rate limit exceeded":           "rate_limit",
		"grant lease expired; requeued": "lease_expired",
		"something else":                "dispatch_error",
	}
	for in, want := range cases {
		if got := ClassifyFailureClass(in); got != want {
			t.Fatalf("ClassifyFailureClass(%q)=%q want %q", in, got, want)
		}
	}
}
