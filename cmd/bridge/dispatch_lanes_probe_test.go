package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/lanelledger"
)

// S4 wiring: probe reads a real dispatch JSONL + real lanes DB and
// names drift ids; S3 error: missing DB is explicit, never drift_ok.
func TestDispatchLanesProbeReport(t *testing.T) {
	dir := t.TempDir()
	ledger := filepath.Join(dir, "dispatches.jsonl")
	body := "{\"dispatch_id\":\"dsp-1\",\"kind\":\"started\"}\n" +
		"{\"dispatch_id\":\"dsp-2\",\"kind\":\"started\"}\n"
	if err := os.WriteFile(ledger, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(dir, "bridge.db")
	l, err := lanelledger.Open(context.Background(),
		lanelledger.Options{Path: db, Role: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := l.Register(context.Background(), lanelledger.RegisterInput{
		LaneID: "lane-1", DispatchID: "dsp-1", Source: "test"}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Register(context.Background(), lanelledger.RegisterInput{
		LaneID: "lane-9", DispatchID: "dsp-9", Source: "test"}); err != nil {
		t.Fatal(err)
	}
	l.Close()
	out := dispatchLanesProbeReport(ledger, db)
	for _, want := range []string{
		"dispatch-lanes-probe", "ledger=2", "lanes=2", "drift=2",
		"missing_in_lanes=dsp-2", "missing_in_ledger=dsp-9",
		"drift_ok=false",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("out %q missing %q", out, want)
		}
	}
}

func TestDispatchLanesProbeMissingDB(t *testing.T) {
	dir := t.TempDir()
	ledger := filepath.Join(dir, "dispatches.jsonl")
	if err := os.WriteFile(ledger, []byte(
		"{\"dispatch_id\":\"dsp-1\",\"kind\":\"started\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out := dispatchLanesProbeReport(ledger, filepath.Join(dir, "nope.db"))
	if !strings.Contains(out, "drift_ok=false") ||
		!strings.Contains(out, "error=") {
		t.Fatalf("missing DB must be explicit error: %q", out)
	}
}
