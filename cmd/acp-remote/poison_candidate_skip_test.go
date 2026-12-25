package main

// Poison-candidate switching, offline fixture (2026-12-25).
//
// Shape: candidate A selected -> fatal/no-progress -> short breaker opens;
// candidate B same; healthy C must be selected next, never re-selecting a
// breaker-open poison candidate on stepNext or on a stepRetry restart of
// the runTargets loop. When every remaining candidate is breaker-open the
// loop must NOT skip into terminal: existing backoff/retry owns that case.

import (
	"errors"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
)

func TestPoisonCandidateSkipTwoPoisonThirdSelected(t *testing.T) {
	isolateOASpawnTest(t)
	a := stepTarget("poison-a")
	b := stepTarget("poison-b")
	c := stepTarget("healthy-c")
	if _, err := markSpawnBreaker(a, "mcp_tunnel_failed", errors.New("wrapper install exit=1")); err != nil {
		t.Fatal(err)
	}
	if _, err := markArtifactBreaker(b, errors.New("artifact ensure exit=1")); err != nil {
		t.Fatal(err)
	}
	targets := []preflight.Target{a, b, c}
	now := time.Now()
	// Simulate the runTargets selection walk: first non-skipped wins.
	selected := -1
	for i := range targets {
		if skip, reason := poisonCandidateSkip(targets, i, now); skip {
			t.Logf("skip %s: %s", targets[i].Backend.Name, reason)
			continue
		}
		selected = i
		break
	}
	if selected != 2 {
		t.Fatalf("two poison candidates must be skipped, third selected; selected=%d", selected)
	}
	if skip, _ := poisonCandidateSkip(targets, 2, now); skip {
		t.Fatal("healthy candidate must not be skipped")
	}
}

func TestPoisonCandidateSkipAllPoisonNotTerminal(t *testing.T) {
	isolateOASpawnTest(t)
	a := stepTarget("poison-a")
	b := stepTarget("poison-b")
	if _, err := markSpawnBreaker(a, "checkout_not_ready", errors.New("checkout dead")); err != nil {
		t.Fatal(err)
	}
	if _, err := markSpawnBreaker(b, "agent_probe_failed", errors.New("probe dead")); err != nil {
		t.Fatal(err)
	}
	targets := []preflight.Target{a, b}
	now := time.Now()
	// Last remaining candidate: no skip, so backoff/retry (not fatal) owns it.
	if skip, _ := poisonCandidateSkip(targets, 1, now); skip {
		t.Fatal("last poison candidate must not be skipped into terminal")
	}
	// First has a later candidate but it is also poison: skipping A still
	// lands on B which then backoffs; either way no candidate is lost.
	if skip, _ := poisonCandidateSkip(targets, 0, now); !skip {
		t.Fatal("poison candidate with a later candidate must be skipped")
	}
}

func TestPoisonCandidateSkipExpiredBreakerHalfOpen(t *testing.T) {
	isolateOASpawnTest(t)
	a := stepTarget("poison-a")
	c := stepTarget("healthy-c")
	if _, err := markSpawnBreaker(a, "mcp_tunnel_failed", errors.New("wrapper install exit=1")); err != nil {
		t.Fatal(err)
	}
	// Expire the breaker: half-open, selectable again.
	path := spawnBreakerPath()
	st := readSpawnBreakerLocked(path)
	e := st.Backends["poison-a"]
	e.UntilUnix = time.Now().Add(-time.Second).Unix()
	st.Backends["poison-a"] = e
	if err := writeSpawnBreakerLocked(path, st); err != nil {
		t.Fatal(err)
	}
	targets := []preflight.Target{a, c}
	if skip, reason := poisonCandidateSkip(targets, 0, time.Now()); skip {
		t.Fatalf("expired breaker must be half-open/selectable, skipped: %s", reason)
	}
}
