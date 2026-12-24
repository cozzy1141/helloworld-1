package bridgedb

import (
	"context"
	"testing"
)

// Orca phase-1 fixture: head/state CAS + stale_receipt event.
// A change settled at head B must not be advanced by a late receipt
// carrying the superseded head A; the attempt is recorded once as a
// stale_receipt pipeline_event and replaying it is a no-op.
func staleReceiptObs(state, head string, ts int64) PipelineObservation {
	return PipelineObservation{
		Change: PipelineChange{
			ChangeID: "lane-orca-1", Repo: "bridge", Branch: "fix/orca",
			LaneID: "lane-orca-1", ExternalID: "ext-orca-1",
			HeadSHA: head, Marker: "ORCA-DONE", State: state,
			Source: PipelineSourceOwner, CreatedAtMS: 1000, UpdatedAtMS: ts,
			MetadataJSON: `{}`,
		},
		Train: PipelineTrain{
			TrainID: "train:lane-orca-1", ChangeID: "lane-orca-1",
			Repo: "bridge", Branch: "fix/orca", LaneID: "lane-orca-1",
			HeadSHA: head, Marker: "ORCA-DONE", State: state, Phase: "observed",
			Source: PipelineSourceOwner, CreatedAtMS: 1000, UpdatedAtMS: ts,
			MetadataJSON: `{}`,
		},
	}
}

func countStaleReceiptEvents(t *testing.T, st *Store) int {
	t.Helper()
	events, err := st.ListPipelineEvents(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range events {
		if e.Kind == "stale_receipt" {
			n++
			if e.ChangeID != "lane-orca-1" {
				t.Fatalf("stale_receipt event change_id=%q", e.ChangeID)
			}
		}
	}
	return n
}

func TestPipelineStaleHeadReceiptBlockedAndRecordedOnce(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	headA := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	headB := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	// running@A -> running@B (head registration, same state) -> settled@B.
	for _, obs := range []PipelineObservation{
		staleReceiptObs("running", headA, 1000),
		staleReceiptObs("running", headB, 2000),
		staleReceiptObs("settled", headB, 3000),
	} {
		if _, err := st.RecordPipelineObservation(ctx, obs); err != nil {
			t.Fatalf("seed observation state=%s head=%s: %v", obs.Change.State, obs.Change.HeadSHA, err)
		}
	}

	// Late receipt from the superseded head A tries to advance settled->merged.
	res, err := st.RecordPipelineObservation(ctx, staleReceiptObs("merged", headA, 4000))
	if err != nil {
		t.Fatalf("stale receipt observation: %v", err)
	}
	if res.ChangeChanged || res.TrainChanged {
		t.Fatalf("stale receipt must not advance change/train: %+v", res)
	}
	if res.EventsAppended != 1 {
		t.Fatalf("stale receipt must append exactly one stale_receipt event, got %d", res.EventsAppended)
	}
	got, err := st.GetPipelineChange(ctx, "lane-orca-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.State != "settled" || got.HeadSHA != headB || got.UpdatedAtMS != 3000 {
		t.Fatalf("change after stale receipt = %+v, want settled@B ts3000 unchanged", got)
	}
	if n := countStaleReceiptEvents(t, st); n != 1 {
		t.Fatalf("stale_receipt events=%d want 1", n)
	}

	// Replaying the same stale receipt (even newer) dedups: no second event.
	res, err = st.RecordPipelineObservation(ctx, staleReceiptObs("merged", headA, 5000))
	if err != nil {
		t.Fatalf("stale receipt replay: %v", err)
	}
	if res.ChangeChanged || res.EventsAppended != 0 {
		t.Fatalf("stale receipt replay must be no-op: %+v", res)
	}
	if n := countStaleReceiptEvents(t, st); n != 1 {
		t.Fatalf("stale_receipt events after replay=%d want 1", n)
	}
	got, _ = st.GetPipelineChange(ctx, "lane-orca-1")
	if got.State != "settled" || got.HeadSHA != headB {
		t.Fatalf("change after stale replay = %+v", got)
	}
}

func TestPipelineDuplicateSameOutcomeSameHeadIdempotent(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	headB := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	obs := staleReceiptObs("settled", headB, 3000)
	if _, err := st.RecordPipelineObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	before, err := st.ListPipelineEvents(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	res, err := st.RecordPipelineObservation(ctx, obs)
	if err != nil {
		t.Fatal(err)
	}
	if res.ChangeChanged || res.TrainChanged || res.EventsAppended != 0 {
		t.Fatalf("duplicate same outcome+head must be idempotent: %+v", res)
	}
	after, err := st.ListPipelineEvents(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(after) != len(before) || countStaleReceiptEvents(t, st) != 0 {
		t.Fatalf("duplicate added events: before=%d after=%d", len(before), len(after))
	}
}

func TestPipelineDifferentOutcomeSameHeadKeepsExistingSemantics(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	headB := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	if _, err := st.RecordPipelineObservation(ctx, staleReceiptObs("settled", headB, 3000)); err != nil {
		t.Fatal(err)
	}
	// Different outcome at the current head: existing semantics (newer
	// observation advances, change_updated history, no stale_receipt).
	res, err := st.RecordPipelineObservation(ctx, staleReceiptObs("merged", headB, 4000))
	if err != nil {
		t.Fatal(err)
	}
	if !res.ChangeChanged {
		t.Fatalf("same-head transition must advance: %+v", res)
	}
	got, err := st.GetPipelineChange(ctx, "lane-orca-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.State != "merged" || got.HeadSHA != headB {
		t.Fatalf("change after same-head transition = %+v", got)
	}
	if n := countStaleReceiptEvents(t, st); n != 0 {
		t.Fatalf("same-head transition recorded %d stale_receipt events, want 0", n)
	}
}
