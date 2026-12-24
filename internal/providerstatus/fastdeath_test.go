package providerstatus

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// Fixture shape from 2026-12-24 probe: colab onboard starting -> 1s offboard
// failed, no error field anywhere (H1: death cause unobservable).
func TestClassifyFastDeathsProbeFixture(t *testing.T) {
	events := []Event{
		{TS: 1798101820, Event: "onboard", Backend: "colab-1", Detail: "starting"},
		{TS: 1798101821, Event: "offboard", Backend: "colab-1", Detail: "failed"},
		{TS: 1798101900, Event: "onboard", Backend: "colab-2", Detail: "starting"},
		{TS: 1798101902, Event: "offboard", Backend: "colab-2", Detail: "failed", Error: "quota exhausted"},
		// Slow death (>5s) must not count as fast_death.
		{TS: 1798102000, Event: "onboard", Backend: "colab-3", Detail: "starting"},
		{TS: 1798102060, Event: "offboard", Backend: "colab-3", Detail: "failed", Error: "oom"},
		// Healthy onboard, no terminal failure.
		{TS: 1798102100, Event: "onboard", Backend: "colab-4", Detail: "starting"},
		{TS: 1798102103, Event: "register", Backend: "colab-4", Detail: "healthy"},
	}
	sum := ClassifyFastDeaths(events)
	if sum.Total != 2 {
		t.Fatalf("Total=%d want 2 (%+v)", sum.Total, sum)
	}
	// Missing cause must be explicit "unknown", never empty/0.
	if sum.ByReason["unknown"] != 1 {
		t.Fatalf("ByReason unknown=%d want 1 (%v)", sum.ByReason["unknown"], sum.ByReason)
	}
	if sum.ByReason["quota exhausted"] != 1 {
		t.Fatalf("ByReason quota=%v", sum.ByReason)
	}
	if len(sum.Deaths) != 2 || sum.Deaths[0].Backend != "colab-1" || sum.Deaths[0].DeltaS != 1 || sum.Deaths[0].Reason != "unknown" {
		t.Fatalf("Deaths=%+v", sum.Deaths)
	}
}

func TestClassifyFastDeathsRepeatedCyclesAndMsTimestamps(t *testing.T) {
	base := int64(1798101820000) // ms
	events := []Event{
		{TS: base, Event: "starting", Backend: "colab-1"},
		{TS: base + 1000, Event: "failed", Backend: "colab-1"},
		{TS: base + 10000, Event: "starting", Backend: "colab-1"},
		{TS: base + 15000, Event: "failed", Backend: "colab-1", Detail: "auth rejected"},
		{TS: base + 20000, Event: "starting", Backend: "colab-1"},
		{TS: base + 26000, Event: "failed", Backend: "colab-1"}, // 6s: not fast
	}
	sum := ClassifyFastDeaths(events)
	if sum.Total != 2 || sum.ByReason["unknown"] != 1 || sum.ByReason["auth rejected"] != 1 {
		t.Fatalf("sum=%+v", sum)
	}
}

func TestErrorFieldPassthroughWriteLoadMirror(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "colab.json")
	st := Status{
		Provider: "colab", Kind: "leased", UpdatedAt: 1798101900,
		Error: "rotation: no account after loss",
		Backends: []Backend{
			{Name: "colab-2", State: "failed", Error: "quota exhausted"},
		},
		Events: []Event{
			{TS: 1798101900, Event: "onboard", Backend: "colab-2", Detail: "starting"},
			{TS: 1798101902, Event: "offboard", Backend: "colab-2", Detail: "failed", Error: "quota exhausted"},
			{TS: 1798101820, Event: "onboard", Backend: "colab-1", Detail: "starting"},
			{TS: 1798101821, Event: "offboard", Backend: "colab-1", Detail: "failed"},
		},
	}
	if err := AtomicWriteFile(path, st); err != nil {
		t.Fatalf("AtomicWriteFile: %v", err)
	}
	raw, _ := os.ReadFile(path)
	for _, want := range []string{`"error": "rotation: no account after loss"`, `"error": "quota exhausted"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("written JSON missing %s:\n%s", want, raw)
		}
	}
	loaded, err := LoadFile(path)
	if err != nil {
		t.Fatalf("LoadFile: %v", err)
	}
	if loaded.Error != st.Error || loaded.Backends[0].Error != "quota exhausted" || loaded.Events[1].Error != "quota exhausted" {
		t.Fatalf("error fields dropped on load: %+v", loaded)
	}

	ctx := context.Background()
	dbPath := filepath.Join(dir, "bridge.db")
	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Role: "test-writer"})
	if err != nil {
		t.Fatalf("bridgedb.Open: %v", err)
	}
	defer store.Close()
	stats, err := Mirror(ctx, store, loaded, MirrorOptions{Now: time.Unix(1798101900, 0)})
	if err != nil {
		t.Fatalf("Mirror: %v", err)
	}
	if stats.FastDeath != 2 || stats.FastDeathByReason["unknown"] != 1 || stats.FastDeathByReason["quota exhausted"] != 1 {
		t.Fatalf("mirror fast_death stats=%+v", stats)
	}
	rows, err := store.ListProviderStatus(ctx, "")
	if err != nil || len(rows) != 1 {
		t.Fatalf("ListProviderStatus rows=%v err=%v", rows, err)
	}
	if !strings.Contains(rows[0].PayloadJSON, "quota exhausted") {
		t.Fatalf("backend payload dropped error: %s", rows[0].PayloadJSON)
	}
}
