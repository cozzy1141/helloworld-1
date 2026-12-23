package taskrates

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func ptr(v float64) *float64 { return &v }

func okObservation(name string, numerator, denominator int64) Observation {
	return Observation{
		RateName: name, WindowMS: 900000, ObservedAtMS: 1000,
		Numerator: numerator, Denominator: denominator, Status: StatusOK,
		Rate: ptr(float64(numerator) / float64(denominator)), SourceFingerprint: "fp-ok",
	}
}

func unknownObservation(name, reason string) Observation {
	return Observation{
		RateName: name, WindowMS: 900000, ObservedAtMS: 1000,
		Status: StatusUnknown, UnknownReason: reason, SourceFingerprint: "fp-unknown",
	}
}

func TestObservationValidationAndDedupeKey(t *testing.T) {
	o := okObservation(RateOrphan, 1, 10)
	if err := o.Validate(); err != nil {
		t.Fatalf("valid observation rejected: %v", err)
	}
	key := o.DedupeKey()
	if key != o.DedupeKey() {
		t.Fatal("dedupe key is not stable")
	}
	if len(key) < len(DedupePrefix) || key[:len(DedupePrefix)] != DedupePrefix {
		t.Fatalf("dedupe key %q lacks prefix %q", key, DedupePrefix)
	}
	if got := (Observation{RateName: RateSpawnFailure, WindowMS: 3600000, ObservedAtMS: 1000, Numerator: 1, Denominator: 10, Status: StatusOK, Rate: ptr(0.1), SourceFingerprint: "fp-ok"}).DedupeKey(); got == key {
		t.Fatal("different rate names must not share a dedupe key")
	}
	if err := (Observation{RateName: RateOrphan, WindowMS: 1, ObservedAtMS: 1, Status: StatusOK, Rate: ptr(0)}).Validate(); err == nil {
		t.Fatal("OK with zero denominator must be invalid")
	}
	if err := (Observation{RateName: RateOrphan, WindowMS: 1, ObservedAtMS: 1, Status: StatusUnknown, Rate: ptr(0)}).Validate(); err == nil {
		t.Fatal("UNKNOWN carrying a rate must be invalid")
	}
	if err := (Observation{RateName: RateOrphan, WindowMS: 1, ObservedAtMS: 1, Status: StatusUnknown}).Validate(); err == nil {
		t.Fatal("UNKNOWN without a reason must be invalid")
	}
}

func TestWireWritesReadsReconcilesAndDedupes(t *testing.T) {
	ctx := context.Background()
	st, err := bridgedb.Open(ctx, bridgedb.Options{Path: filepath.Join(t.TempDir(), "bridge.db"), Role: "test", NoRegister: true})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer st.Close()

	obs := []Observation{
		okObservation(RateOrphan, 1, 10),
		okObservation(RateSkipNoFollowup, 0, 5),
		okObservation(RateSpawnFailure, 2, 10),
	}
	res, err := Wire(ctx, st, obs)
	if err != nil {
		t.Fatalf("wire: %v", err)
	}
	if res.Written != 3 || res.ReplayNew != 0 {
		t.Fatalf("written=%d replay_new=%d want 3/0", res.Written, res.ReplayNew)
	}
	if len(res.Latest) != 3 {
		t.Fatalf("latest=%d want 3", len(res.Latest))
	}
	for _, row := range res.Reconcile {
		if row.Class != "MATCH" {
			t.Fatalf("reconcile %s class=%s reason=%s", row.RateName, row.Class, row.Reason)
		}
	}
	for _, c := range res.Checks {
		if c.Status != "PASS" {
			t.Fatalf("check %s=%s %s", c.ID, c.Status, c.Detail)
		}
	}
}

func TestUnknownNeverRendersAsZero(t *testing.T) {
	ctx := context.Background()
	st, err := bridgedb.Open(ctx, bridgedb.Options{Path: filepath.Join(t.TempDir(), "bridge.db"), Role: "test", NoRegister: true})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer st.Close()

	obs := []Observation{unknownObservation(RateOrphan, "no_spawn_attempts")}
	res, err := Wire(ctx, st, obs)
	if err != nil {
		t.Fatalf("wire: %v", err)
	}
	if len(res.Latest) != 1 {
		t.Fatalf("latest=%d want 1", len(res.Latest))
	}
	got := res.Latest[0]
	if got.Status != StatusUnknown || got.Rate != nil {
		t.Fatalf("UNKNOWN rendered as status=%s rate=%v; must stay UNKNOWN/nil", got.Status, got.Rate)
	}
	if got.UnknownReason == "" {
		t.Fatal("UNKNOWN lost its reason")
	}
}

func TestReconcileFlagsMismatchAndOrphan(t *testing.T) {
	expected := []Observation{okObservation(RateOrphan, 1, 10)}
	actualObs := okObservation(RateOrphan, 2, 10)
	actual := []Persisted{{Observation: actualObs, Seq: 2, DedupeKey: actualObs.DedupeKey()}}
	rows := Reconcile(expected, actual)
	if len(rows) != 1 || rows[0].Class != "DIFF" {
		t.Fatalf("rows=%+v want one DIFF", rows)
	}
	rows = Reconcile(expected, append(actual, Persisted{Observation: okObservation(RateSpawnFailure, 0, 1), Seq: 3}))
	if len(rows) != 2 || rows[1].Class != "UNKNOWN" || rows[1].Reason != "orphan_observation" {
		t.Fatalf("rows=%+v want orphan UNKNOWN", rows)
	}
}
