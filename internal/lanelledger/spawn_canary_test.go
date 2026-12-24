package lanelledger

import (
	"math"
	"testing"
	"time"
)

// Spawn canary probe: reconciler periodically writes spawn health counts
// over the most recent N sessions so keeper/main session read a true row
// instead of hand-counting transcripts. Missing data is UNKNOWN (nil
// pointers / Known=false), never a fabricated 0.

func canaryFixture20() ([]SpawnCanarySample, int64) {
	base := int64(1_767_000_000_000)
	samples := make([]SpawnCanarySample, 0, 20)
	for i := 1; i <= 20; i++ {
		s := SpawnCanarySample{
			LaneID:            laneIDFor(i),
			StartedAtMS:       base + int64(i)*60_000,
			HasExternal:       true,
			PromptOnlyChecked: true,
		}
		switch i {
		case 13, 14: // prompt-only cancelled (external id, no agent output)
			s.PromptOnly = true
			s.SpawnCancelled = true
		case 15, 16: // cancelled before external id
			s.HasExternal = false
			s.SpawnCancelled = true
		}
		samples = append(samples, s)
	}
	return samples, base
}

func laneIDFor(i int) string {
	return "session-" + string(rune('a'+i-1))
}

func TestSpawnCanaryCountsFixture20(t *testing.T) {
	samples, base := canaryFixture20()
	// Shuffle deterministically: counting must order by start time itself.
	for i, j := 0, len(samples)-1; i < j; i, j = i+1, j-1 {
		samples[i], samples[j] = samples[j], samples[i]
	}
	p := ComputeSpawnCanary(samples, 20, base+21*60_000)
	if !p.Known {
		t.Fatalf("probe not known: %+v", p)
	}
	if p.WindowN != 20 || p.WindowSessions == nil || *p.WindowSessions != 20 {
		t.Fatalf("window n/sessions = %d/%v, want 20/20", p.WindowN, p.WindowSessions)
	}
	if p.WindowStartMS == nil || *p.WindowStartMS != base+60_000 {
		t.Fatalf("window_start = %v, want %d", p.WindowStartMS, base+60_000)
	}
	if p.WindowEndMS == nil || *p.WindowEndMS != base+20*60_000 {
		t.Fatalf("window_end = %v, want %d", p.WindowEndMS, base+20*60_000)
	}
	if p.ExternalCount == nil || *p.ExternalCount != 18 {
		t.Fatalf("external_count = %v, want 18", p.ExternalCount)
	}
	if p.ExternalRate == nil || math.Abs(*p.ExternalRate-0.9) > 1e-9 {
		t.Fatalf("external_rate = %v, want 0.9", p.ExternalRate)
	}
	if p.PromptOnlyCount == nil || *p.PromptOnlyCount != 2 {
		t.Fatalf("prompt_only_count = %v, want 2", p.PromptOnlyCount)
	}
	if p.PromptOnlyRate == nil || math.Abs(*p.PromptOnlyRate-0.1) > 1e-9 {
		t.Fatalf("prompt_only_rate = %v, want 0.1", p.PromptOnlyRate)
	}
	if p.SpawnCancelledCount == nil || *p.SpawnCancelledCount != 4 {
		t.Fatalf("spawn_cancelled_count = %v, want 4", p.SpawnCancelledCount)
	}
	// Last 4 sessions (17..20) are clean; cancelled streak is broken.
	if p.ConsecutiveZeroCancelled == nil || *p.ConsecutiveZeroCancelled != 4 {
		t.Fatalf("consecutive_zero_cancelled = %v, want 4", p.ConsecutiveZeroCancelled)
	}
	if p.ConsecutiveSpawnCancelled == nil || *p.ConsecutiveSpawnCancelled != 0 {
		t.Fatalf("consecutive_spawn_cancelled = %v, want observed 0", p.ConsecutiveSpawnCancelled)
	}
}

func TestSpawnCanaryTrailingCancelledStreak(t *testing.T) {
	base := int64(1_767_000_000_000)
	var samples []SpawnCanarySample
	for i := 1; i <= 5; i++ {
		samples = append(samples, SpawnCanarySample{
			LaneID: laneIDFor(i), StartedAtMS: base + int64(i)*1000, HasExternal: true,
		})
	}
	for i := 6; i <= 8; i++ { // newest three: spawn cancelled, no external
		samples = append(samples, SpawnCanarySample{
			LaneID: laneIDFor(i), StartedAtMS: base + int64(i)*1000, SpawnCancelled: true,
		})
	}
	p := ComputeSpawnCanary(samples, 20, base+9000)
	if !p.Known || p.ConsecutiveSpawnCancelled == nil || *p.ConsecutiveSpawnCancelled != 3 {
		t.Fatalf("consecutive_spawn_cancelled = %+v, want 3", p)
	}
	if p.ConsecutiveZeroCancelled == nil || *p.ConsecutiveZeroCancelled != 0 {
		t.Fatalf("consecutive_zero_cancelled = %v, want observed 0", p.ConsecutiveZeroCancelled)
	}
	if p.WindowSessions == nil || *p.WindowSessions != 8 {
		t.Fatalf("window_sessions = %v, want 8 (fewer than N is still known)", p.WindowSessions)
	}
}

func TestSpawnCanaryWindowTruncatesToRecentN(t *testing.T) {
	samples, base := canaryFixture20()
	p := ComputeSpawnCanary(samples, 5, base+21*60_000) // sessions 16..20
	if !p.Known || p.WindowSessions == nil || *p.WindowSessions != 5 {
		t.Fatalf("window_sessions = %+v, want 5", p)
	}
	if p.WindowStartMS == nil || *p.WindowStartMS != base+16*60_000 {
		t.Fatalf("window_start = %v, want %d", p.WindowStartMS, base+16*60_000)
	}
	if p.ExternalCount == nil || *p.ExternalCount != 4 {
		t.Fatalf("external_count = %v, want 4", p.ExternalCount)
	}
}

func TestSpawnCanaryEmptyIsUnknownNeverZero(t *testing.T) {
	for _, samples := range [][]SpawnCanarySample{
		nil,
		{},
		{{LaneID: "session-x", StartedAtMS: 0, HasExternal: true}}, // no start: unorderable
	} {
		p := ComputeSpawnCanary(samples, 20, 1_767_000_000_000)
		if p.Known {
			t.Fatalf("empty/unorderable set must be UNKNOWN: %+v", p)
		}
		if p.Reason == "" {
			t.Fatalf("UNKNOWN probe needs a reason: %+v", p)
		}
		if p.WindowSessions != nil || p.ExternalCount != nil || p.ExternalRate != nil ||
			p.PromptOnlyCount != nil || p.PromptOnlyRate != nil ||
			p.SpawnCancelledCount != nil || p.ConsecutiveSpawnCancelled != nil ||
			p.ConsecutiveZeroCancelled != nil || p.WindowStartMS != nil || p.WindowEndMS != nil {
			t.Fatalf("UNKNOWN probe must carry nil counts, never 0: %+v", p)
		}
	}
}

func TestSpawnCanaryWriteReadRoundtripAndUnknownRow(t *testing.T) {
	l, _ := testLedger(t)
	ctx := t.Context()

	// No probe row yet: reader reports UNKNOWN, not zeros.
	p, err := l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if p.Known || p.ExternalRate != nil || p.Reason == "" {
		t.Fatalf("missing probe row must read UNKNOWN: %+v", p)
	}

	samples, base := canaryFixture20()
	want := ComputeSpawnCanary(samples, 20, base+21*60_000)
	if err := l.WriteSpawnCanary(ctx, want); err != nil {
		t.Fatal(err)
	}
	got, err := l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Known || got.ExternalCount == nil || *got.ExternalCount != 18 ||
		got.PromptOnlyCount == nil || *got.PromptOnlyCount != 2 ||
		got.ConsecutiveZeroCancelled == nil || *got.ConsecutiveZeroCancelled != 4 ||
		got.WindowStartMS == nil || *got.WindowStartMS != *want.WindowStartMS ||
		got.WindowEndMS == nil || *got.WindowEndMS != *want.WindowEndMS ||
		got.GeneratedAtMS != want.GeneratedAtMS {
		t.Fatalf("roundtrip mismatch:\n got %+v\nwant %+v", got, want)
	}
	if got.ExternalRate == nil || math.Abs(*got.ExternalRate-0.9) > 1e-9 {
		t.Fatalf("roundtrip external_rate = %v, want 0.9", got.ExternalRate)
	}

	// An UNKNOWN tick replaces the row with an explicit unknown marker so
	// readers distinguish "probe ran, no data" from a stale healthy row.
	unknown := ComputeSpawnCanary(nil, 20, base+22*60_000)
	if err := l.WriteSpawnCanary(ctx, unknown); err != nil {
		t.Fatal(err)
	}
	got, err = l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got.Known || got.ExternalCount != nil || got.Reason == "" ||
		got.GeneratedAtMS != unknown.GeneratedAtMS {
		t.Fatalf("unknown tick must read back UNKNOWN: %+v", got)
	}

	// Bounded storage: current-state replace keeps row count small.
	var n int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM metrics_samples WHERE source=?`, SpawnCanarySource).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n == 0 || n > 20 {
		t.Fatalf("spawn-canary metrics rows = %d, want bounded current-state set", n)
	}
}

func TestReconcileWritesSpawnCanaryProbe(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	for i, ext := range []string{"ext-a", "ext-b", "ext-c"} {
		at := now.Add(-time.Duration(30-i*5) * time.Minute)
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: "session-canary-" + ext, State: StateRunning, ExternalID: ext,
			DispatchedAt: at.UnixMilli(), CreatedAt: at.UnixMilli(), UpdatedAt: now.UnixMilli(),
		}); err != nil {
			t.Fatal(err)
		}
	}
	res, err := l.ReconcileLanes(ctx, ReconcileOptions{
		Now: now, TranscriptRoot: dir, InboxRoot: dir,
		SkipCodegSync: true, SkipDispatchSync: true, SkipTaskSync: true,
		DisableSettle: true, DisableEvaluate: true,
		MaterializeSpawnCanary: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.SpawnCanary == nil || !res.SpawnCanary.Known {
		t.Fatalf("reconcile result missing known spawn canary: %+v", res.SpawnCanary)
	}
	if res.SpawnCanary.WindowSessions == nil || *res.SpawnCanary.WindowSessions != 3 ||
		res.SpawnCanary.ExternalCount == nil || *res.SpawnCanary.ExternalCount != 3 {
		t.Fatalf("spawn canary counts wrong: %+v", res.SpawnCanary)
	}
	latest, err := l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !latest.Known || latest.GeneratedAtMS != res.SpawnCanary.GeneratedAtMS {
		t.Fatalf("persisted probe does not match reconcile result: %+v vs %+v", latest, res.SpawnCanary)
	}
}
