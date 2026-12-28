package claim

import (
	"errors"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 28, 17, 0, 0, 0, time.UTC)

func TestClaimLifecycle(t *testing.T) {
	s := NewStore()
	l1, err := s.Acquire("cas", "a", time.Minute, t0) // C1
	if err != nil || l1.Fence < 1 {
		t.Fatalf("C1 %v %+v", err, l1)
	}
	_, err = s.Acquire("cas", "b", time.Minute, t0) // C2
	var held *ErrHeld
	if !errors.As(err, &held) || held.Holder != "a" {
		t.Fatalf("C2 %v", err)
	}
	l1b, err := s.Acquire("cas", "a", time.Minute, t0.Add(30*time.Second)) // C3
	if err != nil || l1b.Fence != l1.Fence || !l1b.Expires.After(l1.Expires) {
		t.Fatalf("C3 %v %+v", err, l1b)
	}
	if err := s.Release("cas", "b", l1.Fence); err == nil { // C5
		t.Fatal("C5 wrong owner released")
	}
	if err := s.Release("cas", "a", l1.Fence+99); err == nil {
		t.Fatal("C5 wrong fence released")
	}
	if !s.Check("cas", "a", l1.Fence, t0.Add(40*time.Second)) { // C7
		t.Fatal("C7 holder check false")
	}
	l2, err := s.Acquire("cas", "b", time.Minute, t0.Add(2*time.Minute)) // C4 expired
	if err != nil || l2.Fence <= l1.Fence {
		t.Fatalf("C4 %v %+v", err, l2)
	}
	if s.Check("cas", "a", l1.Fence, t0.Add(2*time.Minute)) {
		t.Fatal("C7 stale fence accepted")
	}
	if err := s.Release("cas", "b", l2.Fence); err != nil { // C6
		t.Fatal(err)
	}
	l3, err := s.Acquire("cas", "c", time.Minute, t0.Add(3*time.Minute))
	if err != nil || l3.Fence <= l2.Fence {
		t.Fatalf("C6 fence reused %v %+v", err, l3)
	}
}

func TestClaimBadInput(t *testing.T) {
	s := NewStore()
	for _, tc := range []struct {
		r, o string
		ttl  time.Duration
	}{{"", "a", time.Minute}, {"cas", "", time.Minute}, {"cas", "a", 0}} {
		if _, err := s.Acquire(tc.r, tc.o, tc.ttl, t0); err == nil {
			t.Errorf("C8 accepted %+v", tc)
		}
	}
}
