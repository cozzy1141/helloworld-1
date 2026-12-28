package kernel

import (
	"testing"

	"github.com/stickland1101/bridge/internal/funnel/c3"
)

func TestBoundedRoundsExpire(t *testing.T) {
	it := Item{ID: "x", State: Unverified}
	v := c3.Verdict{State: Unverified}
	for i := 0; i < MaxRounds; i++ {
		it = Advance(it, "", v)
	}
	if it.State != Blocked {
		t.Fatalf("3 rounds no handle must expire blocked, got %+v", it)
	}
	// Terminal: even a deliverable verdict cannot resurrect it.
	it = Advance(it, "new", c3.Verdict{State: Deliverable})
	if it.State != Blocked {
		t.Fatalf("blocked is terminal, got %+v", it)
	}
}

func TestSameHandleIsNotNewEvidence(t *testing.T) {
	it := Item{ID: "x", State: Unverified, LastHandle: "h1"}
	v := c3.Verdict{State: Unverified}
	it = Advance(it, "h1", v)
	if it.Round != 1 {
		t.Fatalf("carryover must consume a round, got %+v", it)
	}
	it = Advance(it, "h2", v)
	if it.Round != 0 || it.LastHandle != "h2" {
		t.Fatalf("new handle resets counter, got %+v", it)
	}
}

func TestDeliverableNeedsNewHandleAndC3(t *testing.T) {
	it := Item{ID: "x", State: Unverified}
	it = Advance(it, "", c3.Verdict{State: Deliverable})
	if it.State == Deliverable {
		t.Fatal("deliverable without new handle is fake done")
	}
	it = Advance(Item{ID: "y", State: Unverified}, "h", c3.Verdict{State: Deliverable})
	if it.State != Deliverable {
		t.Fatalf("new handle + C3 deliverable must deliver, got %+v", it)
	}
}

func TestEvidenceHashDedupIdentity(t *testing.T) {
	a := EvidenceHash("k", []byte(`{"a":1}`))
	if a != EvidenceHash("k", []byte(`{"a":1}`)) || a == EvidenceHash("k2", []byte(`{"a":1}`)) {
		t.Fatal("hash must be stable per kind+payload and differ across kinds")
	}
}
