package bridgedb

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestRelaySnapshotRollback(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "owner.db"), ExclusiveWriter: true})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	at := time.Now().UnixMilli()
	in := RelaySnapshot{ObservedAtMS: at, Groups: []ObservedRelayGroup{{Port: 18881, Agents: 1, Enabled: true}}}
	first, err := db.PublishRelaySnapshot(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.SQL().ExecContext(ctx, `CREATE TRIGGER fail_event BEFORE INSERT ON events
		BEGIN SELECT RAISE(ABORT,'forced event failure'); END`); err != nil {
		t.Fatal(err)
	}
	in.ObservedAtMS++
	in.Groups = []ObservedRelayGroup{}
	if _, err := db.PublishRelaySnapshot(ctx, in); err == nil {
		t.Fatal("unexpected commit after event failure")
	}
	if got, err := db.ReadRelayObservation(ctx); err != nil || !reflect.DeepEqual(got, first) {
		t.Fatalf("rows and watermark not rolled back: %+v, %v; want %+v", got, err, first)
	}
	if events, err := db.QueryEvents(ctx, EventQuery{Kind: "relay.snapshot_changed"}); err != nil || len(events) != 1 {
		t.Fatalf("unexpected events after rollback: %+v, %v", events, err)
	}
	if _, err := db.SQL().ExecContext(ctx, `DROP TRIGGER fail_event`); err != nil {
		t.Fatal(err)
	}
	if got, err := db.PublishRelaySnapshot(ctx, in); err != nil || got.Revision != 2 || got.Groups == nil || len(got.Groups) != 0 {
		t.Fatalf("deletion should create observed zero: %+v, %v", got, err)
	}
}

func TestRelaySnapshotRejectsAmbiguousOrUnsafeInput(t *testing.T) {
	at := time.Now().UnixMilli()
	for _, groups := range [][]ObservedRelayGroup{
		nil,
		{{Port: 0}},
		{{Port: 18881, Agents: -1}},
		{{Port: 18881}, {Port: 18881}},
		{{Port: 18881, Members: []string{"name", "name"}}},
		{{Port: 18881, Backends: []string{"https://user:secret@example.com/"}}},
	} {
		if _, _, err := normalizeRelaySnapshot(RelaySnapshot{ObservedAtMS: at, Groups: groups}, at); !errors.Is(err, ErrInvalid) {
			t.Fatalf("accepted invalid relay groups: %v (%v)", groups, err)
		}
	}
}

// TestRelaySnapshotSameSecondContentChangeAdvancesRevision is the fail-first
// regression for the 1018 new problem: relay-status.json timestamps are
// second-granularity, so a real content change inside the same second must
// replace the current snapshot instead of being delayed by ErrConflict.
func TestRelaySnapshotSameSecondContentChangeAdvancesRevision(t *testing.T) {
	ctx := context.Background()
	db, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "owner.db"), ExclusiveWriter: true})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	at := time.Now().UnixMilli()
	first := RelaySnapshot{ObservedAtMS: at, Groups: []ObservedRelayGroup{{
		Port: 18881, Enabled: true, Agents: 3,
		Members: []string{"colab-a", "colab-a-1", "colab-a-2"}, Backends: []string{"colab-a"},
	}}}
	got, err := db.PublishRelaySnapshot(ctx, first)
	if err != nil || got.Revision != 1 {
		t.Fatalf("first publish revision=%d err=%v, want 1", got.Revision, err)
	}
	// Identical retransmission remains an idempotent no-op.
	got, err = db.PublishRelaySnapshot(ctx, first)
	if err != nil || got.Revision != 1 {
		t.Fatalf("identical same-second retransmission revision=%d err=%v, want 1", got.Revision, err)
	}

	changed := RelaySnapshot{ObservedAtMS: at, Groups: []ObservedRelayGroup{{
		Port: 18881, Enabled: true, Agents: 1,
		Members: []string{"colab-a"}, Backends: []string{"colab-a"},
	}}}
	got, err = db.PublishRelaySnapshot(ctx, changed)
	if err != nil {
		t.Fatalf("same-second changed snapshot must be accepted, not ErrConflict: %v", err)
	}
	if got.Revision != 2 {
		t.Fatalf("same-second changed snapshot revision=%d, want 2", got.Revision)
	}
	obs, err := db.ReadRelayObservation(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if obs.Revision != 2 || obs.ObservedAtMS != at || len(obs.Groups) != 1 || obs.Groups[0].Agents != 1 {
		t.Fatalf("observation after same-second change=%+v, want revision=2 agents=1 at=%d", obs, at)
	}

	older := changed
	older.ObservedAtMS = at - 1
	if _, err := db.PublishRelaySnapshot(ctx, older); !errors.Is(err, ErrConflict) {
		t.Fatalf("older snapshot err=%v, want ErrConflict", err)
	}
}
