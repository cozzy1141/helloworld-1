package bridgedb

import (
	"context"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/telemetry"
)

// seedTelemetryHistory inserts history rows at the given observed_at_ms
// offsets (age before now) via the public upsert path, so current rows are
// populated exactly as production writes leave them.
func seedTelemetryHistory(t *testing.T, s *Store, nowMS int64, ages ...time.Duration) {
	t.Helper()
	for _, age := range ages {
		obs := nowMS - age.Milliseconds()
		snap := telemetry.Snapshot{
			Backend: "exec-a", CapturedAtMS: ptrI64(obs),
			Source: telemetry.SourceMeasured, MemTotalMB: ptrI64(4096),
		}
		if _, err := s.UpsertExecutorTelemetry(context.Background(), snap, obs); err != nil {
			t.Fatalf("seed age %v: %v", age, err)
		}
	}
}

func historyCount(t *testing.T, s *Store) int64 {
	t.Helper()
	var n int64
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM executor_telemetry_history`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func currentCount(t *testing.T, s *Store) int64 {
	t.Helper()
	var n int64
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM executor_telemetry_current`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPruneExecutorTelemetryHistoryAgeKeepsNewDeletesOld(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	day := 24 * time.Hour
	seedTelemetryHistory(t, s, now.UnixMilli(), 40*day, 31*day, 29*day, time.Hour)
	if got := historyCount(t, s); got != 4 {
		t.Fatalf("seeded history=%d want 4", got)
	}

	res, err := s.PruneExecutorTelemetryHistory(context.Background(),
		ExecutorTelemetryHistoryRetentionPolicy{MaxAgeMS: DefaultExecutorTelemetryHistoryMaxAgeMS})
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if res.DeletedByAge != 2 || res.DeletedByCap != 0 || res.DeletedTotal != 2 || res.Remaining != 2 {
		t.Fatalf("prune result=%+v", res)
	}
	if res.CutoffMS != now.UnixMilli()-DefaultExecutorTelemetryHistoryMaxAgeMS {
		t.Fatalf("cutoff=%d", res.CutoffMS)
	}
	if res.OldestObservedAtMS != now.Add(-40*day).UnixMilli() ||
		res.NewestObservedAtMS != now.Add(-31*day).UnixMilli() {
		t.Fatalf("deleted bounds oldest=%d newest=%d", res.OldestObservedAtMS, res.NewestObservedAtMS)
	}
	if res.RemainingOldestObservedAtMS != now.Add(-29*day).UnixMilli() {
		t.Fatalf("remaining oldest=%d", res.RemainingOldestObservedAtMS)
	}
	if got := historyCount(t, s); got != 2 {
		t.Fatalf("history after=%d want 2", got)
	}
	// current table is never touched by history prune.
	if got := currentCount(t, s); got != 1 {
		t.Fatalf("current after=%d want 1", got)
	}
	cur, err := s.GetExecutorTelemetry(context.Background(), "exec-a")
	if err != nil || cur.ObservedAtMS != now.Add(-time.Hour).UnixMilli() {
		t.Fatalf("current row changed: %+v err=%v", cur, err)
	}

	// Idempotent: a second run deletes nothing.
	res2, err := s.PruneExecutorTelemetryHistory(context.Background(),
		ExecutorTelemetryHistoryRetentionPolicy{MaxAgeMS: DefaultExecutorTelemetryHistoryMaxAgeMS})
	if err != nil {
		t.Fatalf("prune again: %v", err)
	}
	if res2.DeletedTotal != 0 || res2.Remaining != 2 || historyCount(t, s) != 2 {
		t.Fatalf("second prune not idempotent: %+v", res2)
	}
}

func TestPruneExecutorTelemetryHistoryDryRunAndUnlimited(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	day := 24 * time.Hour
	seedTelemetryHistory(t, s, now.UnixMilli(), 90*day, 40*day, time.Hour)

	dry, err := s.PruneExecutorTelemetryHistory(context.Background(),
		ExecutorTelemetryHistoryRetentionPolicy{
			MaxAgeMS: DefaultExecutorTelemetryHistoryMaxAgeMS, DryRun: true,
		})
	if err != nil {
		t.Fatalf("dry-run: %v", err)
	}
	if dry.WouldDelete != 2 || dry.DeletedTotal != 2 || dry.Remaining != 1 ||
		dry.BytesEstimated <= 0 || !dry.DryRun {
		t.Fatalf("dry-run result=%+v", dry)
	}
	if dry.OldestObservedAtMS != now.Add(-90*day).UnixMilli() ||
		dry.NewestObservedAtMS != now.Add(-40*day).UnixMilli() ||
		dry.RemainingOldestObservedAtMS != now.Add(-time.Hour).UnixMilli() {
		t.Fatalf("dry-run bounds=%+v", dry)
	}
	if got := historyCount(t, s); got != 3 {
		t.Fatalf("dry-run deleted rows: history=%d want 3", got)
	}

	// 0 = unlimited on both dimensions: nothing is deleted, ever.
	res, err := s.PruneExecutorTelemetryHistory(context.Background(),
		ExecutorTelemetryHistoryRetentionPolicy{MaxAgeMS: 0, MaxRows: 0})
	if err != nil {
		t.Fatalf("unlimited prune: %v", err)
	}
	if res.DeletedTotal != 0 || res.Remaining != 3 || historyCount(t, s) != 3 {
		t.Fatalf("unlimited prune deleted: %+v", res)
	}
	if res.RemainingOldestObservedAtMS != now.Add(-90*day).UnixMilli() {
		t.Fatalf("unlimited remaining oldest=%d", res.RemainingOldestObservedAtMS)
	}
}

func TestPruneExecutorTelemetryHistoryRowCapAndBatches(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	// 7 rows, all inside the age window; cap keeps the newest 3.
	for i := 7; i >= 1; i-- {
		seedTelemetryHistory(t, s, now.UnixMilli(), time.Duration(i)*time.Hour)
	}
	res, err := s.PruneExecutorTelemetryHistory(context.Background(),
		ExecutorTelemetryHistoryRetentionPolicy{MaxRows: 3, BatchSize: 2})
	if err != nil {
		t.Fatalf("cap prune: %v", err)
	}
	if res.DeletedByAge != 0 || res.DeletedByCap != 4 || res.DeletedTotal != 4 || res.Remaining != 3 {
		t.Fatalf("cap result=%+v", res)
	}
	if res.Batches < 2 {
		t.Fatalf("batch size 2 deleting 4 rows should take >=2 batches, got %d", res.Batches)
	}
	hist, err := s.ListExecutorTelemetryHistory(context.Background(), "exec-a", 10)
	if err != nil || len(hist) != 3 {
		t.Fatalf("history=%v err=%v", hist, err)
	}
	if hist[2].ObservedAtMS != now.Add(-3*time.Hour).UnixMilli() {
		t.Fatalf("oldest kept=%d want %d", hist[2].ObservedAtMS, now.Add(-3*time.Hour).UnixMilli())
	}
	if currentCount(t, s) != 1 {
		t.Fatalf("current touched by cap prune")
	}
}

func TestPruneExecutorTelemetryHistoryRejectsNegative(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	for _, p := range []ExecutorTelemetryHistoryRetentionPolicy{
		{MaxAgeMS: -1}, {MaxRows: -1}, {BatchSize: -1},
	} {
		if _, err := s.PruneExecutorTelemetryHistory(context.Background(), p); err == nil {
			t.Fatalf("policy %+v accepted", p)
		}
	}
}

// Regression: cap excess smaller than one batch must not delete past the
// cap (the cap DELETE has no WHERE bound; batch limit must clamp to the
// remaining excess). Also exercises a snapshot-read-only store (no clock)
// for dry-run, which previously panicked in nowMS.
func TestPruneExecutorTelemetryHistoryCapExcessBelowBatchAndSnapshotDryRun(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	seedTelemetryHistory(t, s, now.UnixMilli(), 3*time.Hour, 2*time.Hour, time.Hour)

	snap, err := OpenSnapshotReadOnly(context.Background(), s.Path())
	if err != nil {
		t.Fatalf("snapshot open: %v", err)
	}
	dry, err := snap.PruneExecutorTelemetryHistory(context.Background(),
		ExecutorTelemetryHistoryRetentionPolicy{MaxRows: 2, DryRun: true})
	snap.Close()
	if err != nil {
		t.Fatalf("snapshot dry-run: %v", err)
	}
	if dry.WouldDelete != 1 || dry.Remaining != 2 {
		t.Fatalf("snapshot dry-run=%+v", dry)
	}
	if got := historyCount(t, s); got != 3 {
		t.Fatalf("dry-run deleted: history=%d want 3", got)
	}

	res, err := s.PruneExecutorTelemetryHistory(context.Background(),
		ExecutorTelemetryHistoryRetentionPolicy{MaxRows: 2})
	if err != nil {
		t.Fatalf("cap prune: %v", err)
	}
	if res.DeletedByCap != 1 || res.Remaining != 2 || historyCount(t, s) != 2 {
		t.Fatalf("cap overshoot: %+v history=%d", res, historyCount(t, s))
	}
}
