package relaybytes

import (
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func metric(pool, group, face string, at int64, epoch string, bytes uint64) bridgedb.RelayWireMetric {
	return bridgedb.RelayWireMetric{ObservedAtMS: at, Pool: pool, Group: group, Face: face, Epoch: epoch, Bytes: bytes}
}

func TestSummarizeIsPerPoolAndDoesNotCollapseFaces(t *testing.T) {
	rows := []bridgedb.RelayWireMetric{
		metric("colab", "9001", "control_in", 10, "e1", 100),
		metric("colab", "9001", "payload_in", 10, "e1", 500),
		metric("colab", "9002", "control_in", 10, "e1", 7),
		metric("kaggle", "9003", "control_in", 10, "e1", 11),
		// Older epoch for the same key must not be added a second time.
		metric("colab", "9001", "control_in", 5, "e0", 90),
	}
	got := Summarize(rows)
	if len(got) != 2 || got[0].Pool != "colab" || got[0].Groups != 2 {
		t.Fatalf("summaries=%+v", got)
	}
	if got[0].Faces["control_in"] != 107 || got[0].Faces["payload_in"] != 500 {
		t.Fatalf("colab faces=%+v", got[0].Faces)
	}
	if _, ok := got[0].Faces["total"]; ok {
		t.Fatal("faces must not be collapsed into a total")
	}
}

func TestReconcileFailsClosed(t *testing.T) {
	stored := []bridgedb.RelayWireMetric{
		metric("colab", "9001", "control_in", 100, "e1", 50),
		metric("colab", "9001", "payload_in", 100, "e1", 500),
		metric("kaggle", "9002", "control_in", 100, "old", 9),
		metric("kaggle", "9002", "tunnel_in", 100, "e1", 30),
	}
	live := []Live{
		{Pool: "colab", Group: "9001", Epoch: "e1", AtMS: 100, Faces: map[string]uint64{"control_in": 50, "payload_in": 501}},
		{Pool: "kaggle", Group: "9002", Epoch: "new", AtMS: 100, Faces: map[string]uint64{"control_in": 1}},
		{Pool: "unknown", Group: "9003", Epoch: "e1", AtMS: 100, Faces: map[string]uint64{"control_in": 1}},
	}
	r := Reconcile(live, stored)
	if r.OK {
		t.Fatalf("reconcile must not pass: %+v", r)
	}
	if r.Match != 1 || r.Mismatch != 1 || r.Reset != 1 || r.UnknownPool != 1 || r.MissingLive != 1 {
		t.Fatalf("counts=%+v entries=%+v", r, r.Entries)
	}
	// A newer stored sample may be larger than an older live snapshot, but a
	// live counter above it is impossible within one epoch.
	older := []Live{{Pool: "kaggle", Group: "9002", Epoch: "e1", AtMS: 50, Faces: map[string]uint64{"tunnel_in": 31}}}
	if got := Reconcile(older, stored); got.OK || got.Mismatch != 1 {
		t.Fatalf("older live snapshot with larger counter must mismatch: %+v", got)
	}
	// Empty input is not an observed zero and therefore not a pass.
	if got := Reconcile(nil, nil); got.OK || got.Checked != 0 {
		t.Fatalf("empty reconcile must be unknown, not pass: %+v", got)
	}
}
