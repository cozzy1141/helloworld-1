package bridgedb

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func openPipelineTestStore(t *testing.T) *Store {
	t.Helper()
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), Role: "pipeline-test"})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestPipelineObservationIdempotentAndImmutableHistory(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	obs := PipelineObservation{
		Change: PipelineChange{
			ChangeID: "lane-pipe-1", Repo: "bridge", Branch: "fix/pipe",
			LaneID: "lane-pipe-1", ExternalID: "ext-pipe-1",
			HeadSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Marker: "PIPE-DONE",
			State: "running", Source: PipelineSourceOwner,
			CreatedAtMS: 1000, UpdatedAtMS: 1000, MetadataJSON: `{"model":"pi"}`,
		},
		Train: PipelineTrain{
			TrainID: "train:lane-pipe-1", ChangeID: "lane-pipe-1",
			Repo: "bridge", Branch: "fix/pipe", LaneID: "lane-pipe-1",
			HeadSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Marker: "PIPE-DONE",
			State: "running", Phase: "observed", Source: PipelineSourceOwner,
			CreatedAtMS: 1000, UpdatedAtMS: 1000, MetadataJSON: `{"model":"pi"}`,
		},
	}
	first, err := st.RecordPipelineObservation(ctx, obs)
	if err != nil {
		t.Fatalf("first observation: %v", err)
	}
	if !first.ChangeCreated || !first.TrainCreated || first.EventsAppended != 2 {
		t.Fatalf("first write result = %+v, want created change+train and 2 events", first)
	}
	second, err := st.RecordPipelineObservation(ctx, obs)
	if err != nil {
		t.Fatalf("replay observation: %v", err)
	}
	if second.ChangeCreated || second.TrainCreated || second.ChangeChanged || second.TrainChanged || second.EventsAppended != 0 {
		t.Fatalf("replayed write must be idempotent: %+v", second)
	}
	snap, err := st.PipelineSnapshot(ctx, 0)
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	if len(snap.Changes) != 1 || len(snap.Trains) != 1 || len(snap.Events) != 2 {
		t.Fatalf("counts after replay changes=%d trains=%d events=%d want 1/1/2",
			len(snap.Changes), len(snap.Trains), len(snap.Events))
	}
	eventsBefore := append([]PipelineEvent(nil), snap.Events...)

	// A newer state transition appends immutable history and preserves created_at.
	obs.Change.State = "settled"
	obs.Change.UpdatedAtMS = 2000
	obs.Train.State = "settled"
	obs.Train.UpdatedAtMS = 2000
	third, err := st.RecordPipelineObservation(ctx, obs)
	if err != nil {
		t.Fatalf("transition observation: %v", err)
	}
	if !third.ChangeChanged || !third.TrainChanged || third.EventsAppended != 2 {
		t.Fatalf("transition result=%+v want changed change+train and 2 new events", third)
	}
	snap, err = st.PipelineSnapshot(ctx, 0)
	if err != nil {
		t.Fatalf("snapshot after transition: %v", err)
	}
	if len(snap.Events) != 4 {
		t.Fatalf("events=%d want 4 append-only rows", len(snap.Events))
	}
	for i, want := range eventsBefore {
		got := snap.Events[i]
		if got.EventID != want.EventID || got.EventKey != want.EventKey ||
			got.PayloadJSON != want.PayloadJSON || got.CreatedAtMS != want.CreatedAtMS {
			t.Fatalf("history row %d mutated: before=%+v after=%+v", i, want, got)
		}
	}
	gotChange, err := st.GetPipelineChange(ctx, "lane-pipe-1")
	if err != nil {
		t.Fatal(err)
	}
	if gotChange.State != "settled" || gotChange.CreatedAtMS != 1000 || gotChange.UpdatedAtMS != 2000 {
		t.Fatalf("change after transition = %+v", gotChange)
	}

	// Older observations never regress state or timestamps.
	obs.Change.State = "running"
	obs.Change.UpdatedAtMS = 1500
	obs.Train.State = "running"
	obs.Train.UpdatedAtMS = 1500
	stale, err := st.RecordPipelineObservation(ctx, obs)
	if err != nil {
		t.Fatalf("stale observation: %v", err)
	}
	if stale.ChangeChanged || stale.TrainChanged || stale.EventsAppended != 0 {
		t.Fatalf("stale observation must be ignored: %+v", stale)
	}
	gotChange, _ = st.GetPipelineChange(ctx, "lane-pipe-1")
	if gotChange.State != "settled" || gotChange.UpdatedAtMS != 2000 {
		t.Fatalf("stale observation regressed change: %+v", gotChange)
	}

	// Direct event append is idempotent for identical content and refuses to
	// rewrite history when the same key carries different content.
	ev := PipelineEvent{
		EventKey: "manual:event:1", ChangeID: "lane-pipe-1", TrainID: "train:lane-pipe-1",
		LaneID: "lane-pipe-1", Kind: "operator_note", Source: "test",
		Reason: "audit", PayloadJSON: `{"note":"ok"}`, CreatedAtMS: 3000,
	}
	saved, added, err := st.AppendPipelineEvent(ctx, ev)
	if err != nil || !added || saved.EventID == 0 {
		t.Fatalf("append event saved=%+v added=%v err=%v", saved, added, err)
	}
	_, added, err = st.AppendPipelineEvent(ctx, ev)
	if err != nil || added {
		t.Fatalf("duplicate event must be no-op: added=%v err=%v", added, err)
	}
	conflict := ev
	conflict.PayloadJSON = `{"note":"rewritten"}`
	if _, _, err := st.AppendPipelineEvent(ctx, conflict); !errors.Is(err, ErrConflict) {
		t.Fatalf("same event key with different payload err=%v want ErrConflict", err)
	}
	final, err := st.ListPipelineEvents(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(final) != 5 || final[4].PayloadJSON != `{"note":"ok"}` {
		t.Fatalf("immutable events final count=%d last=%+v", len(final), final[len(final)-1])
	}
}

func TestPipelineReconcileDetectsMissingAndStateMismatch(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	if _, err := st.SQL().ExecContext(ctx,
		`INSERT INTO lanes(lane_id,state,source,created_at,updated_at) VALUES(?,?,?,?,?)`,
		"lane-rec-1", "running", SourceBridge, 1000, 1000); err != nil {
		t.Fatalf("seed lane: %v", err)
	}
	rec, err := st.ReconcilePipeline(ctx)
	if err != nil {
		t.Fatalf("reconcile empty projection: %v", err)
	}
	if rec.OK || len(rec.MissingChanges) != 1 || rec.MissingChanges[0] != "lane-rec-1" {
		t.Fatalf("expected missing change, got %+v", rec)
	}
	obs := PipelineObservation{
		Change: PipelineChange{
			ChangeID: "lane-rec-1", LaneID: "lane-rec-1", State: "running",
			Source: PipelineSourceOwner, CreatedAtMS: 1000, UpdatedAtMS: 1000,
		},
		Train: PipelineTrain{
			TrainID: "train:lane-rec-1", ChangeID: "lane-rec-1",
			LaneID: "lane-rec-1", State: "running", Phase: "observed",
			Source: PipelineSourceOwner, CreatedAtMS: 1000, UpdatedAtMS: 1000,
		},
	}
	if _, err := st.RecordPipelineObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	rec, err = st.ReconcilePipeline(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !rec.OK || len(rec.StateMismatches) != 0 {
		t.Fatalf("reconcile complete projection must pass: %+v", rec)
	}
	if _, err := st.SQL().ExecContext(ctx,
		`UPDATE lanes SET state='settled', updated_at=2000 WHERE lane_id=?`, "lane-rec-1"); err != nil {
		t.Fatal(err)
	}
	rec, err = st.ReconcilePipeline(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if rec.OK || len(rec.StateMismatches) != 1 || !strings.Contains(rec.StateMismatches[0], "lane-rec-1") {
		t.Fatalf("expected state mismatch, got %+v", rec)
	}
	obs.Change.State = "settled"
	obs.Change.UpdatedAtMS = 2000
	obs.Train.State = "settled"
	obs.Train.UpdatedAtMS = 2000
	if _, err := st.RecordPipelineObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	rec, err = st.ReconcilePipeline(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !rec.OK || rec.Changes != 1 || rec.Trains != 1 || rec.Events != 4 {
		t.Fatalf("reconcile after transition = %+v", rec)
	}
}

// TestPipelineSchemaHasNoSeparateTrainChangesTable locks the in-repo design
// truth: a train is related to its change by trains.change_id and history is
// pipeline_events. A separate train_changes join table is not part of the
// schema, so its accidental introduction (or a missing pipeline table) fails
// this test.
func TestPipelineSchemaHasNoSeparateTrainChangesTable(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	var n int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='train_changes'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("unexpected separate train_changes table: count=%d", n)
	}
	for _, table := range []string{"changes", "trains", "pipeline_events"} {
		if err := st.SQL().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, table).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Fatalf("pipeline table %s missing: count=%d", table, n)
		}
	}
	obs := PipelineObservation{
		Change: PipelineChange{
			ChangeID: "lane-rel-1", LaneID: "lane-rel-1", State: "running",
			Source: PipelineSourceOwner, CreatedAtMS: 1000, UpdatedAtMS: 1000,
		},
		Train: PipelineTrain{
			TrainID: "train:lane-rel-1", ChangeID: "lane-rel-1", LaneID: "lane-rel-1",
			State: "running", Phase: "observed", Source: PipelineSourceOwner,
			CreatedAtMS: 1000, UpdatedAtMS: 1000,
		},
	}
	if _, err := st.RecordPipelineObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	var changeID string
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT t.change_id FROM trains t JOIN changes c ON c.change_id=t.change_id WHERE t.train_id=?`,
		obs.Train.TrainID).Scan(&changeID); err != nil {
		t.Fatalf("train->change relation: %v", err)
	}
	if changeID != obs.Change.ChangeID {
		t.Fatalf("train change_id=%q want %q", changeID, obs.Change.ChangeID)
	}
	var events int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM pipeline_events e
		 JOIN changes c ON c.change_id=e.change_id
		 JOIN trains t ON t.train_id=e.train_id`).Scan(&events); err != nil {
		t.Fatalf("pipeline event relation: %v", err)
	}
	if events < 2 {
		t.Fatalf("pipeline events linked to change+train=%d want >=2", events)
	}
}
