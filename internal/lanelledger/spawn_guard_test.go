package lanelledger

import (
	"testing"
	"time"
)

func guardProbe(streak, cancelled, mature int, short, partial bool) SpawnCanaryProbe {
	n := 20
	ext := mature - cancelled
	rate := float64(ext) / float64(mature)
	zero := 0
	start, end := int64(1000), int64(2000)
	return SpawnCanaryProbe{Known: true, GeneratedAtMS: 3000, WindowN: 20,
		WindowSessions: &n, WindowStartMS: &start, WindowEndMS: &end,
		ExternalCount: &ext, ExternalRate: &rate, PromptOnlyCount: &zero,
		PromptOnlyCheckedCount: &zero, PromptOnlyUnknownCount: &n,
		SpawnCancelledCount: &cancelled, ConsecutiveSpawnCancelled: &zero,
		ConsecutiveZeroCancelled: &streak, PendingCount: &zero,
		PendingExcludedCount: &zero, MatureCount: &mature,
		WindowShort: short, Partial: partial}
}

func TestSpawnGuardVerdicts(t *testing.T) {
	pass := ComputeSpawnGuard(guardProbe(20, 0, 20, false, false), 20, SuccessorCounts{Tickets: 1, WithExternal: 1}, 3000)
	if pass.Verdict != "PASS" || pass.CancelledRate == nil || *pass.CancelledRate != 0 {
		t.Fatalf("pass=%+v", pass)
	}
	fail := ComputeSpawnGuard(guardProbe(3, 1, 20, false, false), 3, SuccessorCounts{Tickets: 1, WithExternal: 1}, 3000)
	if fail.Verdict != "FAIL" || fail.CancelledRate == nil || *fail.CancelledRate != 0.05 {
		t.Fatalf("fail=%+v", fail)
	}
	unk := ComputeSpawnGuard(SpawnCanaryProbe{Reason: "no data", WindowN: 20}, 0, SuccessorCounts{}, 3000)
	if unk.Verdict != "UNKNOWN" || unk.Known || unk.CancelledRate != nil || unk.Streak != nil {
		t.Fatalf("unknown must not fill 0: %+v", unk)
	}
	pending := ComputeSpawnGuard(guardProbe(20, 0, 20, false, false), 20, SuccessorCounts{Tickets: 2, Queued: 2}, 3000)
	if pending.Verdict != "UNKNOWN" || !pending.Known {
		t.Fatalf("successor pending=%+v", pending)
	}
}

func TestSpawnGuardWriterOptIn(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	if _, err := l.Register(ctx, RegisterInput{LaneID: "session-guard", State: StateRunning,
		ExternalID: "ext-g", DispatchedAt: now.Add(-time.Hour).UnixMilli(),
		CreatedAt: now.Add(-time.Hour).UnixMilli(), UpdatedAt: now.UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	base := ReconcileOptions{Now: now, TranscriptRoot: dir, InboxRoot: dir,
		SkipCodegSync: true, SkipDispatchSync: true, SkipTaskSync: true,
		DisableSettle: true, DisableEvaluate: true}
	res, err := l.ReconcileLanes(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	if res.SpawnGuard != nil {
		t.Fatalf("default must not write guard: %+v", res.SpawnGuard)
	}
	base.MaterializeSpawnCanary = true
	base.MaterializeSpawnGuard = true
	res, err = l.ReconcileLanes(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	if res.SpawnGuard == nil || res.SpawnGuard.Verdict == "" {
		t.Fatalf("opt-in guard missing: %+v", res.SpawnGuard)
	}
	latest, err := l.LatestSpawnGuard(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if latest.Verdict != res.SpawnGuard.Verdict || latest.GeneratedAtMS != res.SpawnGuard.GeneratedAtMS {
		t.Fatalf("guard not persisted: %+v vs %+v", latest, res.SpawnGuard)
	}
	var rows int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM metrics_samples WHERE source='spawn-guard'`).Scan(&rows); err != nil || rows == 0 {
		t.Fatalf("spawn-guard rows=%d err=%v", rows, err)
	}
}
