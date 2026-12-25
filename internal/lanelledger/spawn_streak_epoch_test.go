package lanelledger

import (
	"context"
	"path/filepath"
	"testing"
)

func TestResolveStreakEpoch(t *testing.T) {
	t.Setenv("BRIDGE_SPAWN_STREAK_EPOCH_MS", "")
	t.Setenv("BRIDGE_SPAWN_STREAK_EPOCH", "")
	if ms, src := ResolveStreakEpoch(1234); ms != 1234 || src != "option" {
		t.Fatalf("option wins: %d %q", ms, src)
	}
	t.Setenv("BRIDGE_SPAWN_STREAK_EPOCH_MS", "5678")
	if ms, src := ResolveStreakEpoch(0); ms != 5678 || src != "env_ms" {
		t.Fatalf("env ms: %d %q", ms, src)
	}
	t.Setenv("BRIDGE_SPAWN_STREAK_EPOCH_MS", "bogus")
	if ms, src := ResolveStreakEpoch(0); ms != 0 || src != "env_ms_invalid" {
		t.Fatalf("invalid env must be UNKNOWN not guess: %d %q", ms, src)
	}
	t.Setenv("BRIDGE_SPAWN_STREAK_EPOCH_MS", "")
	t.Setenv("BRIDGE_SPAWN_STREAK_EPOCH", "2026-12-25T00:00:00Z")
	if ms, src := ResolveStreakEpoch(0); ms != 1798156800000 || src != "env_rfc3339" {
		t.Fatalf("env rfc3339: %d %q", ms, src)
	}
	t.Setenv("BRIDGE_SPAWN_STREAK_EPOCH", "")
	if ms, src := ResolveStreakEpoch(0); ms != 0 || src != "unset" {
		t.Fatalf("unset: %d %q", ms, src)
	}
}

func TestWriteLatestSpawnStreak(t *testing.T) {
	ctx := context.Background()
	l, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), Role: "test"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	// UNKNOWN epoch: only known=0 row, streak nil on readback.
	v := JudgeZeroCancelledStreak(nil, 0, 20)
	v.EpochSource = "unset"
	v.GeneratedAtMS = 1000
	if err := l.WriteSpawnStreak(ctx, v); err != nil {
		t.Fatal(err)
	}
	got, err := l.LatestSpawnStreak(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got.Known || got.Streak != nil || got.Verdict != "UNKNOWN" || got.EpochSource != "unset" {
		t.Fatalf("unknown readback: %+v", got)
	}
	// Known PASS roundtrip.
	samples := make([]SpawnCanarySample, 20)
	for i := range samples {
		samples[i] = SpawnCanarySample{LaneID: string(rune('a' + i)), StartedAtMS: int64(2000 + i)}
	}
	v = JudgeZeroCancelledStreak(samples, 1000, 20)
	v.EpochSource = "env_ms"
	v.GeneratedAtMS = 3000
	if v.Verdict != "PASS" {
		t.Fatalf("fixture verdict %s %s", v.Verdict, v.Reason)
	}
	if err := l.WriteSpawnStreak(ctx, v); err != nil {
		t.Fatal(err)
	}
	got, err = l.LatestSpawnStreak(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Known || got.Streak == nil || *got.Streak != 20 || got.EpochMS != 1000 || got.EpochSource != "env_ms" {
		t.Fatalf("pass readback: %+v", got)
	}
}
