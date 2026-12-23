package bridgedb

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestRelayWireSamplesAreSeparateFromStructuralRevision(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "wire.db"), ExclusiveWriter: true})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	at := time.Now().UnixMilli()
	groups := []ObservedRelayGroup{{Port: 18881, Enabled: true, Agents: 1, Members: []string{"colab-a"}, Backends: []string{"colab-a"}}}
	first, err := db.PublishRelaySnapshot(ctx, RelaySnapshot{ObservedAtMS: at, Groups: groups,
		Wire: []RelayWire{{Port: 18881, Pool: "colab", Mode: "zstd", Epoch: "e1", Faces: map[string]uint64{"control_in": 10, "payload_out": 20}}}})
	if err != nil {
		t.Fatal(err)
	}
	if first.Revision != 1 {
		t.Fatalf("first revision=%d want 1", first.Revision)
	}
	second, err := db.PublishRelaySnapshot(ctx, RelaySnapshot{ObservedAtMS: at + 1, Groups: groups,
		Wire: []RelayWire{{Port: 18881, Pool: "colab", Mode: "zstd", Epoch: "e1", Faces: map[string]uint64{"control_in": 11, "payload_out": 21}}}})
	if err != nil {
		t.Fatal(err)
	}
	if second.Revision != first.Revision {
		t.Fatalf("wire-only change moved structural revision %d -> %d", first.Revision, second.Revision)
	}
	events, err := db.QueryEvents(ctx, EventQuery{Kind: "relay.snapshot_changed"})
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 {
		t.Fatalf("wire-only change emitted %d structural events, want 1", len(events))
	}
	metrics, err := db.RelayWireMetrics(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(metrics) != 2 {
		t.Fatalf("metrics rows=%d want 2 (replacement, not growth): %+v", len(metrics), metrics)
	}
	for _, m := range metrics {
		switch m.Face {
		case "control_in":
			if m.Bytes != 11 || m.Pool != "colab" || m.Epoch != "e1" || m.ObservedAtMS != at+1 {
				t.Fatalf("control_in sample=%+v", m)
			}
		case "payload_out":
			if m.Bytes != 21 {
				t.Fatalf("payload_out sample=%+v", m)
			}
		default:
			t.Fatalf("unexpected face %q", m.Face)
		}
	}
}

func TestRelayWireRejectsUnknownPortAndKeepsUnknownPool(t *testing.T) {
	at := time.Now().UnixMilli()
	if _, _, _, err := normalizeRelaySnapshot(RelaySnapshot{ObservedAtMS: at,
		Groups: []ObservedRelayGroup{{Port: 18881}},
		Wire:   []RelayWire{{Port: 18882, Faces: map[string]uint64{"control_in": 1}}}}, at); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unknown wire port accepted: %v", err)
	}
	groups, wire, _, err := normalizeRelaySnapshot(RelaySnapshot{ObservedAtMS: at,
		Groups: []ObservedRelayGroup{{Port: 18881}},
		Wire:   []RelayWire{{Port: 18881, Faces: map[string]uint64{"control_in": 0}}}}, at)
	if err != nil || len(groups) != 1 || len(wire) != 1 || wire[0].Pool != "" {
		t.Fatalf("unknown pool must be preserved, not guessed: groups=%+v wire=%+v err=%v", groups, wire, err)
	}
	if _, ok := wire[0].Faces["control_in"]; !ok {
		t.Fatalf("observed zero face was dropped: %+v", wire[0].Faces)
	}
}
