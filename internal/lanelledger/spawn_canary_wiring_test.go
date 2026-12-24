package lanelledger

import (
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// C5 successor wiring口径:
// 1) canary writer is opt-in (MaterializeSpawnCanary, default off);
//    reconciler-owner defaults it on; CLI reconcile-lanes/--watch never
//    writes (no竞写 with the resident owner).
// 2) prompt-only rate denominator is checked sessions only; unchecked
//    sessions are stored as unknown and never enter the denominator.
// 3) immature queued/dispatching sessions are pending_excluded and do
//    not enter the external-rate denominator.
// 4) dispatch_ledger unavailable or List truncation marks the probe
//    partial (counts kept, flagged), never silently complete.
// 5) writer invariant: Known=true with nil required counts is refused.

func TestSpawnCanaryWriterOptInDefaultOff(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	for i, ext := range []string{"ext-a", "ext-b"} {
		at := now.Add(-time.Duration(30-i*5) * time.Minute)
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: "session-optin-" + ext, State: StateRunning, ExternalID: ext,
			DispatchedAt: at.UnixMilli(), CreatedAt: at.UnixMilli(), UpdatedAt: now.UnixMilli(),
		}); err != nil {
			t.Fatal(err)
		}
	}
	base := ReconcileOptions{
		Now: now, TranscriptRoot: dir, InboxRoot: dir,
		SkipCodegSync: true, SkipDispatchSync: true, SkipTaskSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	// Default (CLI reconcile-lanes/--watch shape): no write, no probe.
	res, err := l.ReconcileLanes(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	if res.SpawnCanary != nil {
		t.Fatalf("default reconcile must not compute/write canary: %+v", res.SpawnCanary)
	}
	latest, err := l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if latest.Known {
		t.Fatalf("default reconcile wrote a canary row (竞写): %+v", latest)
	}
	// Opt-in (reconciler-owner shape): writes.
	base.MaterializeSpawnCanary = true
	res, err = l.ReconcileLanes(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	if res.SpawnCanary == nil || !res.SpawnCanary.Known {
		t.Fatalf("opt-in reconcile missing known probe: %+v", res.SpawnCanary)
	}
	latest, err = l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !latest.Known || latest.GeneratedAtMS != res.SpawnCanary.GeneratedAtMS {
		t.Fatalf("opt-in probe not persisted: %+v", latest)
	}
}

func TestSpawnCanaryPromptOnlyCheckedDenominator(t *testing.T) {
	base := int64(1_767_000_000_000)
	samples := []SpawnCanarySample{
		{LaneID: "s1", StartedAtMS: base + 1000, HasExternal: true, PromptOnly: true, PromptOnlyChecked: true, SpawnCancelled: true},
		{LaneID: "s2", StartedAtMS: base + 2000, HasExternal: true, PromptOnlyChecked: true},
		{LaneID: "s3", StartedAtMS: base + 3000, HasExternal: true, PromptOnlyChecked: true},
		{LaneID: "s4", StartedAtMS: base + 4000, HasExternal: true, PromptOnlyChecked: true},
		// Unchecked: transcript unscannable / not eligible. Must not
		// enter the prompt-only denominator.
		{LaneID: "s5", StartedAtMS: base + 5000, HasExternal: true},
		{LaneID: "s6", StartedAtMS: base + 6000, HasExternal: true},
	}
	p := ComputeSpawnCanary(samples, 20, base+7000)
	if !p.Known {
		t.Fatalf("probe not known: %+v", p)
	}
	if p.PromptOnlyCheckedCount == nil || *p.PromptOnlyCheckedCount != 4 {
		t.Fatalf("prompt_only_checked_count = %v, want 4", p.PromptOnlyCheckedCount)
	}
	if p.PromptOnlyUnknownCount == nil || *p.PromptOnlyUnknownCount != 2 {
		t.Fatalf("prompt_only_unknown_count = %v, want 2", p.PromptOnlyUnknownCount)
	}
	// 1/4 checked, not 1/6 window.
	if p.PromptOnlyRate == nil || math.Abs(*p.PromptOnlyRate-0.25) > 1e-9 {
		t.Fatalf("prompt_only_rate = %v, want 0.25 (checked denominator)", p.PromptOnlyRate)
	}
	// Roundtrip preserves checked/unknown.
	l, _ := testLedger(t)
	if err := l.WriteSpawnCanary(t.Context(), p); err != nil {
		t.Fatal(err)
	}
	got, err := l.LatestSpawnCanary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !got.Known || got.PromptOnlyCheckedCount == nil || *got.PromptOnlyCheckedCount != 4 ||
		got.PromptOnlyUnknownCount == nil || *got.PromptOnlyUnknownCount != 2 ||
		got.PromptOnlyRate == nil || math.Abs(*got.PromptOnlyRate-0.25) > 1e-9 {
		t.Fatalf("checked/unknown roundtrip mismatch: %+v", got)
	}
}

func TestSpawnCanaryPromptOnlyNoCheckedRateUnknown(t *testing.T) {
	base := int64(1_767_000_000_000)
	samples := []SpawnCanarySample{
		{LaneID: "s1", StartedAtMS: base + 1000, HasExternal: true},
		{LaneID: "s2", StartedAtMS: base + 2000, HasExternal: true},
	}
	p := ComputeSpawnCanary(samples, 20, base+3000)
	if !p.Known {
		t.Fatalf("probe not known: %+v", p)
	}
	if p.PromptOnlyCheckedCount == nil || *p.PromptOnlyCheckedCount != 0 ||
		p.PromptOnlyUnknownCount == nil || *p.PromptOnlyUnknownCount != 2 {
		t.Fatalf("checked/unknown = %v/%v, want 0/2", p.PromptOnlyCheckedCount, p.PromptOnlyUnknownCount)
	}
	if p.PromptOnlyRate != nil {
		t.Fatalf("prompt_only_rate with zero checked must be UNKNOWN nil, got %v", *p.PromptOnlyRate)
	}
	// Writer accepts checked=0 + nil rate; reader returns nil rate.
	l, _ := testLedger(t)
	if err := l.WriteSpawnCanary(t.Context(), p); err != nil {
		t.Fatalf("write checked=0 probe: %v", err)
	}
	got, err := l.LatestSpawnCanary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !got.Known || got.PromptOnlyRate != nil {
		t.Fatalf("readback rate must stay UNKNOWN nil: %+v", got)
	}
}

func TestSpawnCanaryPendingExcludedQueuedDispatching(t *testing.T) {
	nowMS := int64(1_767_000_600_000)
	rows := []ReconcileRow{
		{LaneID: "s1", State: StateRunning, ExternalID: "ext-1", StartedAt: nowMS - 30*60_000},
		{LaneID: "s2", State: StateRunning, ExternalID: "ext-2", StartedAt: nowMS - 25*60_000},
		// Immature queued/dispatching: outcome not yet decidable.
		{LaneID: "s3", State: StateQueued, StartedAt: nowMS - 60_000},
		{LaneID: "s4", State: StateDispatching, ExternalID: "ext-4", StartedAt: nowMS - 30_000},
		// Old queued is mature evidence (queue exhaustion), counts.
		{LaneID: "s5", State: StateQueued, StartedAt: nowMS - 60*60_000, Class: "spawn_no_ext"},
	}
	p := ComputeSpawnCanary(spawnCanarySamplesFromRows(rows, nowMS), 20, nowMS)
	if !p.Known {
		t.Fatalf("probe not known: %+v", p)
	}
	if p.PendingExcludedCount == nil || *p.PendingExcludedCount != 2 {
		t.Fatalf("pending_excluded_count = %v, want 2", p.PendingExcludedCount)
	}
	if p.MatureCount == nil || *p.MatureCount != 3 {
		t.Fatalf("mature_count = %v, want 3 (5-2 excluded)", p.MatureCount)
	}
	// External over mature only: s1,s2 external, s5 not => 2/3.
	if p.ExternalRate == nil || math.Abs(*p.ExternalRate-2.0/3.0) > 1e-9 {
		t.Fatalf("external_rate = %v, want 2/3", p.ExternalRate)
	}
	l, _ := testLedger(t)
	if err := l.WriteSpawnCanary(t.Context(), p); err != nil {
		t.Fatal(err)
	}
	got, err := l.LatestSpawnCanary(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !got.Known || got.PendingExcludedCount == nil || *got.PendingExcludedCount != 2 {
		t.Fatalf("pending_excluded roundtrip mismatch: %+v", got)
	}
}

func TestSpawnCanaryPartialWhenDispatchLedgerUnavailable(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	at := now.Add(-30 * time.Minute)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "session-partial-a", State: StateRunning, ExternalID: "ext-a",
		DispatchedAt: at.UnixMilli(), CreatedAt: at.UnixMilli(), UpdatedAt: now.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	// Dispatch ledger path is a directory: open fails, source unavailable.
	badLedger := filepath.Join(dir, "dispatch-as-dir")
	if err := os.MkdirAll(badLedger, 0o755); err != nil {
		t.Fatal(err)
	}
	res, err := l.ReconcileLanes(ctx, ReconcileOptions{
		Now: now, TranscriptRoot: dir, InboxRoot: dir, DispatchLedger: badLedger,
		SkipCodegSync: true, SkipTaskSync: true,
		DisableSettle: true, DisableEvaluate: true,
		MaterializeSpawnCanary: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.SpawnCanary == nil || !res.SpawnCanary.Partial || res.SpawnCanary.PartialReason == "" {
		t.Fatalf("dispatch_ledger unavailable must mark probe partial: %+v", res.SpawnCanary)
	}
	latest, err := l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !latest.Partial || latest.PartialReason == "" {
		t.Fatalf("partial flag must persist/read back: %+v", latest)
	}
}

func TestSpawnCanaryWriterRejectsKnownWithNilCounts(t *testing.T) {
	l, _ := testLedger(t)
	ctx := t.Context()
	base := int64(1_767_000_000_000)
	samples := []SpawnCanarySample{
		{LaneID: "s1", StartedAtMS: base + 1000, HasExternal: true, PromptOnlyChecked: true},
	}
	good := ComputeSpawnCanary(samples, 20, base+2000)
	if err := l.WriteSpawnCanary(ctx, good); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*SpawnCanaryProbe){
		"nil external_count":  func(p *SpawnCanaryProbe) { p.ExternalCount = nil },
		"nil external_rate":   func(p *SpawnCanaryProbe) { p.ExternalRate = nil },
		"nil window_sessions": func(p *SpawnCanaryProbe) { p.WindowSessions = nil },
		"nil checked":         func(p *SpawnCanaryProbe) { p.PromptOnlyCheckedCount = nil },
		"nil pending_excluded": func(p *SpawnCanaryProbe) {
			p.PendingExcludedCount = nil
		},
		"nil prompt_rate_checked_positive": func(p *SpawnCanaryProbe) { p.PromptOnlyRate = nil },
	} {
		p := good
		mutate(&p)
		p.GeneratedAtMS = base + 3000
		if err := l.WriteSpawnCanary(ctx, p); err == nil {
			t.Fatalf("%s: Known=true with nil must be refused", name)
		}
	}
	// Refused writes must not clobber the good row.
	got, err := l.LatestSpawnCanary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Known || got.GeneratedAtMS != good.GeneratedAtMS {
		t.Fatalf("refused write clobbered good row: %+v", got)
	}
}
