package branchsla

import (
	"testing"
	"time"
)

func TestDetermineBoundariesAndLifecycle(t *testing.T) {
	t0 := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	ev := func(kind string, at time.Time) Event {
		return Event{Branch: "fix/topic", Kind: kind, At: at, Source: "fixture"}
	}
	at := func(d time.Duration) time.Time { return t0.Add(d) }
	tests := []struct {
		name       string
		events     []Event
		now        time.Time
		wantState  State
		wantReason string
		wantAge    time.Duration
		wantAnchor string
	}{
		{"no events", nil, at(time.Hour), StateUnknown, ReasonNoEvents, 0, ""},
		{"exactly 2h pending", []Event{ev(EventCreate, t0)}, at(2 * time.Hour), StatePending, ReasonPendingUnderWarn, 2 * time.Hour, EventCreate},
		{"2h+1s warn", []Event{ev(EventCreate, t0)}, at(2*time.Hour + time.Second), StateWarn, ReasonPendingWarn, 2*time.Hour + time.Second, EventCreate},
		{"exactly 6h warn", []Event{ev(EventCreate, t0)}, at(6 * time.Hour), StateWarn, ReasonPendingWarn, 6 * time.Hour, EventCreate},
		{"6h+1s p0", []Event{ev(EventCreate, t0)}, at(6*time.Hour + time.Second), StateP0, ReasonPendingP0, 6*time.Hour + time.Second, EventCreate},
		{"exactly 24h p0", []Event{ev(EventCreate, t0)}, at(24 * time.Hour), StateP0, ReasonPendingP0, 24 * time.Hour, EventCreate},
		{"24h+1s zombie", []Event{ev(EventCreate, t0)}, at(24*time.Hour + time.Second), StateZombieCandidate, ReasonInFlightZombie, 24*time.Hour + time.Second, EventCreate},
		{"exactly 2h after merge ok", []Event{ev(EventCreate, t0), ev(EventMerged, at(time.Hour))}, at(3 * time.Hour), StateOK, ReasonMergedAwaitingDelete, 2 * time.Hour, EventMerged},
		{"2h+1s after merge overdue", []Event{ev(EventCreate, t0), ev(EventMerged, at(time.Hour))}, at(3*time.Hour + time.Second), StateOverdue, ReasonMergedNotDeleted, 2*time.Hour + time.Second, EventMerged},
		{"exactly 2h after docs ok", []Event{ev(EventCreate, t0), ev(EventDocsFiled, t0)}, at(2 * time.Hour), StateOK, ReasonDocsAwaitingDelete, 2 * time.Hour, EventDocsFiled},
		{"2h+1s after docs overdue", []Event{ev(EventCreate, t0), ev(EventDocsFiled, t0)}, at(2*time.Hour + time.Second), StateOverdue, ReasonDocsNotDeleted, 2*time.Hour + time.Second, EventDocsFiled},
		{"merged then deleted", []Event{ev(EventCreate, t0), ev(EventMerged, at(time.Hour)), ev(EventDelete, at(2*time.Hour))}, at(10 * time.Hour), StateOK, ReasonDeleted, 8 * time.Hour, EventDelete},
		{"only merged still determines", []Event{ev(EventMerged, t0)}, at(3 * time.Hour), StateOverdue, ReasonMergedNotDeleted, 3 * time.Hour, EventMerged},
		{"only docs still determines", []Event{ev(EventDocsFiled, t0)}, at(3 * time.Hour), StateOverdue, ReasonDocsNotDeleted, 3 * time.Hour, EventDocsFiled},
		{"only delete is closed", []Event{ev(EventDelete, t0)}, at(3 * time.Hour), StateOK, ReasonDeleted, 3 * time.Hour, EventDelete},
		{"recreate resets, does not inherit old merged age", []Event{
			ev(EventCreate, t0), ev(EventMerged, at(time.Hour)), ev(EventDelete, at(2*time.Hour)),
			ev(EventRecreate, at(10*time.Hour)),
		}, at(12 * time.Hour), StatePending, ReasonPendingUnderWarn, 2 * time.Hour, EventRecreate},
		{"create after delete resets", []Event{
			ev(EventCreate, t0), ev(EventDelete, at(time.Hour)), ev(EventCreate, at(10*time.Hour)),
		}, at(32 * time.Hour), StateP0, ReasonPendingP0, 22 * time.Hour, EventCreate},
		{"create after delete resets to zombie after 24h", []Event{
			ev(EventCreate, t0), ev(EventDelete, at(time.Hour)), ev(EventCreate, at(10*time.Hour)),
		}, at(34*time.Hour + time.Second), StateZombieCandidate, ReasonInFlightZombie, 24*time.Hour + time.Second, EventCreate},
		{"future anchor is unknown", []Event{ev(EventCreate, at(time.Hour))}, t0, StateUnknown, ReasonFutureAnchor, 0, EventCreate},
		{"event after delete without new life is unknown", []Event{
			ev(EventCreate, t0), ev(EventDelete, at(time.Hour)), ev(EventMerged, at(2*time.Hour)),
		}, at(3 * time.Hour), StateUnknown, ReasonMissingAfterDelete, 0, EventCreate},
		{"docs older than merged wins overdue", []Event{
			ev(EventCreate, t0), ev(EventDocsFiled, t0), ev(EventMerged, at(time.Hour)),
		}, at(5 * time.Hour), StateOverdue, ReasonDocsNotDeleted, 5 * time.Hour, EventDocsFiled},
	}
	p := DefaultPolicy()
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Determine(Input{Branch: "fix/topic", Events: tt.events}, tt.now, p)
			if err != nil {
				t.Fatal(err)
			}
			if got.State != tt.wantState || got.Reason != tt.wantReason {
				t.Fatalf("state/reason = %s/%s want %s/%s (%+v)", got.State, got.Reason, tt.wantState, tt.wantReason, got)
			}
			if tt.wantAnchor != "" && got.AnchorKind != tt.wantAnchor {
				t.Fatalf("anchor = %q want %q (%+v)", got.AnchorKind, tt.wantAnchor, got)
			}
			if tt.wantAge == 0 {
				if got.HasAge {
					t.Fatalf("unexpected age: %+v", got)
				}
			} else if !got.HasAge || got.Age != tt.wantAge {
				t.Fatalf("age = %s (has=%v) want %s (%+v)", got.Age, got.HasAge, tt.wantAge, got)
			}
		})
	}
}

func TestDetermineMissingEventTimeIsUnknown(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	got, err := Determine(Input{Branch: "fix/x", Events: []Event{{Branch: "fix/x", Kind: EventCreate}}}, now, DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	if got.State != StateUnknown || got.Reason != ReasonMissingEventTime || got.HasAge {
		t.Fatalf("got %+v want UNKNOWN/%s without age", got, ReasonMissingEventTime)
	}
}

func TestDetermineFiltersOtherBranchesAndRepos(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	in := Input{Repo: "bridge", Branch: "fix/x", Events: []Event{
		{Repo: "other", Branch: "fix/x", Kind: EventCreate, At: now.Add(-100 * time.Hour)},
		{Repo: "bridge", Branch: "fix/y", Kind: EventCreate, At: now.Add(-100 * time.Hour)},
	}}
	got, err := Determine(in, now, DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	if got.State != StateUnknown || got.Reason != ReasonNoEvents || got.EventCount != 0 {
		t.Fatalf("foreign events leaked into the verdict: %+v", got)
	}
}

func TestDetermineSortsUnorderedEvents(t *testing.T) {
	t0 := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	in := Input{Branch: "fix/x", Events: []Event{
		{Branch: "fix/x", Kind: EventDelete, At: t0.Add(3 * time.Hour)},
		{Branch: "fix/x", Kind: EventCreate, At: t0},
		{Branch: "fix/x", Kind: EventMerged, At: t0.Add(time.Hour)},
	}}
	got, err := Determine(in, t0.Add(10*time.Hour), DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	if got.State != StateOK || got.Reason != ReasonDeleted {
		t.Fatalf("unordered history not sorted: %+v", got)
	}
}

func TestDetermineRejectsBadInput(t *testing.T) {
	now := time.Now()
	if _, err := Determine(Input{Branch: ""}, now, DefaultPolicy()); err == nil {
		t.Fatal("empty branch must error")
	}
	if _, err := Determine(Input{Branch: "fix/x"}, now, Policy{}); err == nil {
		t.Fatal("open policy must error")
	}
	if _, err := Determine(Input{Branch: "fix/x"}, time.Time{}, DefaultPolicy()); err == nil {
		t.Fatal("zero clock must error")
	}
	bad := DefaultPolicy()
	bad.PendingWarn = bad.PendingP0
	if err := bad.Validate(); err == nil {
		t.Fatal("warn == P0 must be rejected")
	}
}

func TestValidEventKindIsClosed(t *testing.T) {
	for _, k := range []string{EventCreate, EventMerged, EventDocsFiled, EventDelete, EventRecreate} {
		if !ValidEventKind(k) {
			t.Fatalf("%q must be valid", k)
		}
	}
	for _, k := range []string{"", "created", "merge", "unknown"} {
		if ValidEventKind(k) {
			t.Fatalf("%q must be invalid", k)
		}
	}
}
