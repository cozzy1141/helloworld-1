package kernel

import (
	"testing"

	"github.com/stickland1101/bridge/internal/funnel/c3"
)

// B4-2: Advance must not swallow blocked.
func TestV2AdvanceBlockedSameRound(t *testing.T) {
	it := Item{ID: "trunk-gate-1", State: Unverified, Owner: "1de7a1ef", Deadline: "2026-12-29T12:00:00+08:00"}
	v := c3.Verdict{State: Blocked, Reasons: []string{"base_stale"}}
	it = Advance(it, "newhandle", v)
	if it.State != Blocked || len(it.Reasons) == 0 {
		t.Fatalf("new handle + blocked must land blocked with reasons: %+v", it)
	}
	// Successor generation reopens without resurrecting the terminal row.
	s := Successor(it)
	if s.State != Unverified || s.Generation != it.Generation+1 || s.ID == it.ID || s.Owner != it.Owner {
		t.Fatalf("successor generation: %+v from %+v", s, it)
	}
}

// B4-4: dependency wait does not consume rounds.
func TestV2DependencyWait(t *testing.T) {
	it := Item{ID: "trunk-gate-8", State: Unverified, Round: 2, BlockedBy: "trunk-gate-1"}
	for i := 0; i < 5; i++ {
		it = Advance(it, "", c3.Verdict{State: Unverified})
	}
	if it.State != Unverified || it.Round != 2 {
		t.Fatalf("dependency wait must not expire: %+v", it)
	}
	it.BlockedBy = ""
	it = Advance(it, "", c3.Verdict{State: Unverified})
	if it.State != Blocked {
		t.Fatalf("after dependency clears, rounds resume and expire: %+v", it)
	}
}

// B4-6/7: handle canonicalization — key order, ts/run_id/state/report stripped.
func TestV2EvidenceHashCanon(t *testing.T) {
	a := EvidenceHash("trunk_gate_sla", []byte(`{"snapshot_sha256":"abc","ts_utc":"t1","run_id":"r1","state":"unverified"}`))
	b := EvidenceHash("trunk_gate_sla", []byte(`{ "state":"blocked", "run_id":"r2", "ts_utc":"t2", "snapshot_sha256":"abc" }`))
	if a != b {
		t.Fatal("same snapshot rerun must dedup to same handle (probe rerun not a round)")
	}
	c := EvidenceHash("trunk_gate_sla", []byte(`{"snapshot_sha256":"def"}`))
	if a == c {
		t.Fatal("different evidence must differ")
	}
}

// B4-5: guard mapping is one-way and total.
func TestV2GuardMapping(t *testing.T) {
	if GuardState(Deliverable) != "done" || GuardState(Blocked) != "blocked" || GuardState(Unverified) != "running" {
		t.Fatal("deliverable->done, blocked->blocked, unverified->running only")
	}
}
