package lanequeue

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"
)

func TestRefillKeepsFirstPendingCompletion(t *testing.T) {
	ctx := context.Background()
	s, now := testStore(t, 10)
	if err := s.RequestRefill(ctx, "prior wake"); err != nil {
		t.Fatal(err)
	}
	last := *now
	if d, err := s.ClaimRefillTrigger(ctx, last, DefaultRefillRate); err != nil || !d.Triggered {
		t.Fatalf("prior refill: %+v err=%v", d, err)
	}
	a := claimStart(t, s, enqueueTest(t, s, "refill-a", 1).Ticket.TicketID, "repo:refs/heads/a", "root:a")
	b := claimStart(t, s, enqueueTest(t, s, "refill-b", 1).Ticket.TicketID, "repo:refs/heads/b", "root:b")
	acceptFresh(t, s, a)
	acceptFresh(t, s, b)
	verify := verifyStartFunc(func(_ context.Context, start DispatchStart) (string, error) {
		return "receipt:" + start.DispatchID, nil
	})
	*now = last.Add(time.Second)
	first := now.UnixMilli()
	if _, err := s.SettleDispatchStart(ctx, a, verify); err != nil {
		t.Fatal(err)
	}
	*now = last.Add(15 * time.Second)
	if _, err := s.SettleDispatchStart(ctx, b, verify); err != nil {
		t.Fatal(err)
	}
	*now = last.Add(29 * time.Second)
	if err := s.RequestRefill(ctx, "another wake hint"); err != nil {
		t.Fatal(err)
	}
	if d, err := s.ClaimRefillTrigger(ctx, *now, DefaultRefillRate); err != nil || !d.Pending || !d.RateLimited ||
		d.Triggered || d.RequestedAtMS != first || d.NextAllowedAtMS != last.Add(30*time.Second).UnixMilli() {
		t.Fatalf("deferred refill: %+v err=%v; first request=%d", d, err, first)
	}
	*now = last.Add(30 * time.Second)
	if d, err := s.ClaimRefillTrigger(ctx, *now, DefaultRefillRate); err != nil || !d.Triggered || d.RequestedAtMS != first {
		t.Fatalf("coalesced refill: %+v err=%v; first request=%d", d, err, first)
	}
}

// Model a healthy, backlogged single-driver receiver. Uses actual SQLite
// settlement and start transactions, a fake verifier and an injected clock;
// this is a scheduler/queue bound, not a measurement of live endpoint p95.
func TestFencedRefillLatencyHarness(t *testing.T) {
	const samples = 40
	ctx := context.Background()
	s, now := testStore(t, samples+2)
	for i := 0; i <= samples; i++ {
		enqueueTest(t, s, fmt.Sprintf("fenced-refill-%02d", i), samples-i)
	}
	claimNext := func() DispatchStart {
		t.Helper()
		ticket, err := s.ClaimNext(ctx)
		if err != nil || ticket == nil {
			t.Fatalf("claim replacement: %+v err=%v", ticket, err)
		}
		return DispatchStart{TicketID: ticket.TicketID, DispatchID: ticket.DispatchID,
			Epoch: ticket.Epoch, ResourceKey: "repo:refs/heads/reused", WorktreeKey: "root:reused"}
	}
	active := claimNext()
	acceptFresh(t, s, active)
	var latencies []time.Duration
	var lastRefill time.Time
	countDeferred := 0
	for i := 0; i < samples; i++ {
		// Vary the poll phase and time of completion within the rate window.
		*now = now.Add(time.Duration(1+i%12) * time.Second)
		verifiedAt := *now
		bound := active
		verify := verifyStartFunc(func(_ context.Context, start DispatchStart) (string, error) {
			if start != bound {
				return "", ErrUnverifiedCompletion
			}
			return "receipt:" + start.DispatchID, nil
		})
		if _, err := s.SettleDispatchStart(ctx, active, verify); err != nil {
			t.Fatal(err)
		}
		if n, err := s.ActiveSlots(ctx); n != 0 || err != nil {
			t.Fatalf("slot not released by settlement: n=%d err=%v", n, err)
		}
		// The normal path does not depend on inbox. Also exercise a duplicate
		// wake racing with the durable done request for a subset of samples.
		if i%4 == 0 {
			*now = now.Add(time.Second)
			if err := s.RequestRefill(ctx, "duplicate wake hint"); err != nil {
				t.Fatal(err)
			}
		}
		triggered := false
		for poll := verifiedAt.Add(time.Duration(1+i%3) * time.Second); poll.Sub(verifiedAt) < time.Minute; poll = poll.Add(3 * time.Second) {
			*now = poll
			d, err := s.ClaimRefillTrigger(ctx, *now, DefaultRefillRate)
			if err != nil || d.RequestedAtMS != verifiedAt.UnixMilli() {
				t.Fatalf("sample %d: %+v err=%v", i, d, err)
			}
			if d.RateLimited {
				countDeferred++
				continue
			}
			if !d.Triggered || (!lastRefill.IsZero() && now.Sub(lastRefill) < 30*time.Second) {
				t.Fatalf("sample %d refill trigger/rate: %+v", i, d)
			}
			lastRefill = *now
			triggered = true
			break
		}
		if !triggered {
			t.Fatalf("sample %d timed out; do not drop non-acceptances", i)
		}
		active = claimNext()
		*now = now.Add(time.Second) // modeled receiver processing budget
		acceptFresh(t, s, active)
		events, err := s.Events(ctx, active.TicketID)
		if err != nil || len(events) == 0 || events[len(events)-1].Kind != "dispatch_start_accepted" {
			t.Fatalf("sample %d lacks durable acceptance: %+v err=%v", i, events, err)
		}
		acceptedAt := time.UnixMilli(events[len(events)-1].TSMS)
		latencies = append(latencies, acceptedAt.Sub(verifiedAt))
		if _, err := s.SettleDispatchStart(ctx, bound, verify); err != nil {
			t.Fatalf("duplicate done: %v", err)
		}
		if d, err := s.ClaimRefillTrigger(ctx, *now, DefaultRefillRate); err != nil || d.Pending || d.Triggered {
			t.Fatalf("duplicate done refilled: %+v err=%v", d, err)
		}
	}
	if countDeferred == 0 {
		t.Fatal("rate-limit path was not exercised")
	}
	slices.Sort(latencies)
	p95 := latencies[(95*len(latencies)+99)/100-1] // nearest rank
	t.Logf("modeled verified-done -> durable replacement acceptance: n=%d p95=%s max=%s", len(latencies), p95, latencies[len(latencies)-1])
	if p95 >= time.Minute {
		t.Fatalf("p95=%s, want <60s", p95)
	}
}
