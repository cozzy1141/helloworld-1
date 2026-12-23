package relayctl

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestOwnerSnapshotCarriesPoolAndWire(t *testing.T) {
	st := &StatusFile{PID: 42, Updated: 123, Groups: []GroupStatus{{
		ID: "9001", Enabled: true, Agents: 1,
		Wire: &WireStats{Mode: "zstd", Pool: "colab", Epoch: "42-1", ControlIn: 5, PayloadOut: 9},
	}}}
	snap := OwnerSnapshot(st, 123000)
	if len(snap.Groups) != 1 || len(snap.Wire) != 1 {
		t.Fatalf("snapshot=%+v", snap)
	}
	w := snap.Wire[0]
	if w.Port != 9001 || w.Pool != "colab" || w.Epoch != "42-1" || w.Mode != "zstd" {
		t.Fatalf("wire attribution=%+v", w)
	}
	if w.Faces["control_in"] != 5 || w.Faces["payload_out"] != 9 {
		t.Fatalf("wire faces=%+v", w.Faces)
	}
	if _, ok := w.Faces["frames_in"]; ok {
		t.Fatal("frame counts are not bytes and must not enter settlement")
	}
}

func TestWriteUnifiedStatusRecordsWireMetrics(t *testing.T) {
	ctx := context.Background()
	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: filepath.Join(t.TempDir(), "wire.db"), ExclusiveWriter: true})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	st := &StatusFile{PID: 42, Updated: 123, Groups: []GroupStatus{{
		ID: "9001", Enabled: true, Agents: 1,
		Wire: &WireStats{Mode: "zstd", Pool: "kaggle", Epoch: "42-9", TunnelIn: 7},
	}}}
	if err := WriteUnifiedStatus(ctx, store, st); err != nil {
		t.Fatal(err)
	}
	rows, err := store.RelayWireMetrics(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 8 {
		t.Fatalf("rows=%d want 8 faces: %+v", len(rows), rows)
	}
	for _, r := range rows {
		if r.Pool != "kaggle" || r.Group != "9001" || r.Epoch != "42-9" || r.ObservedAtMS != 123000 {
			t.Fatalf("attribution=%+v", r)
		}
		if r.Face == "tunnel_in" && r.Bytes != 7 {
			t.Fatalf("tunnel_in=%+v", r)
		}
	}
}
