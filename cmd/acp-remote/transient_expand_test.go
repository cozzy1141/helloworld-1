package main

// G3: transient 类扩池 (2026-12-25). Deterministic/artifact failures
// reselect from the full candidate pool when the current list is
// exhausted; transient failures only backed off and retried the same
// last candidate, burning the retry budget while a healthy alternative
// sat outside the initial list (explicit single -backend shape).

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
)

func transientExpandRunner(t *testing.T, alts []preflight.Target) *acpRunner {
	t.Helper()
	isolateOASpawnTest(t)
	r := runnerWithColabState(t, t.TempDir()+"/health.json")
	r.ctx = context.Background()
	r.sleepFn = func(time.Duration) bool { return true }
	r.logf = func(string, ...any) {}
	r.inflight = newInflightHold(r.mgr)
	r.transientExpandFn = func(tried []preflight.Target) []preflight.Target {
		return alts
	}
	return r
}

func TestTransientLastCandidateExpandsPool(t *testing.T) {
	healthy := stepTarget("healthy-c")
	r := transientExpandRunner(t, []preflight.Target{healthy})
	a := stepTarget("busy-a")
	r.spawnTargets = []preflight.Target{a}
	s := r.handleStepError(a, errors.New("http 503 service unavailable"), "sync_failed", 0, 1, pushStep)
	if s.action != stepNext {
		t.Fatalf("last transient candidate with healthy alternative must expand+next, got action=%v fatal=%s", s.action, s.fatal)
	}
	if len(r.pendingTransientAlts) != 1 || r.pendingTransientAlts[0].Backend.Name != "healthy-c" {
		t.Fatalf("pending alts = %+v, want [healthy-c]", r.pendingTransientAlts)
	}
}

func TestTransientExpandFiltersBreakerOpenAndSeen(t *testing.T) {
	poison := stepTarget("poison-b")
	healthy := stepTarget("healthy-c")
	r := transientExpandRunner(t, []preflight.Target{poison, healthy, stepTarget("busy-a")})
	if _, err := markSpawnBreaker(poison, "checkout_not_ready", errors.New("checkout dead")); err != nil {
		t.Fatal(err)
	}
	a := stepTarget("busy-a")
	r.spawnTargets = []preflight.Target{a}
	s := r.handleStepError(a, errors.New("connection reset by peer"), "sync_failed", 0, 1, pushStep)
	if s.action != stepNext {
		t.Fatalf("want stepNext, got %v", s.action)
	}
	if len(r.pendingTransientAlts) != 1 || r.pendingTransientAlts[0].Backend.Name != "healthy-c" {
		t.Fatalf("breaker-open/seen must be filtered, pending=%+v", r.pendingTransientAlts)
	}
}

func TestTransientNoAlternativeBacksOffNotTerminal(t *testing.T) {
	r := transientExpandRunner(t, nil)
	a := stepTarget("busy-a")
	r.spawnTargets = []preflight.Target{a}
	s := r.handleStepError(a, errors.New("http 503 service unavailable"), "sync_failed", 0, 1, pushStep)
	if s.action != stepRetry {
		t.Fatalf("no alternative must keep backoff+retry, got action=%v fatal=%s", s.action, s.fatal)
	}
	if len(r.pendingTransientAlts) != 0 {
		t.Fatalf("pending must stay empty, got %+v", r.pendingTransientAlts)
	}
}

func TestTransientNonLastDoesNotExpand(t *testing.T) {
	called := false
	r := transientExpandRunner(t, nil)
	r.transientExpandFn = func(tried []preflight.Target) []preflight.Target {
		called = true
		return []preflight.Target{stepTarget("healthy-c")}
	}
	a := stepTarget("busy-a")
	r.spawnTargets = []preflight.Target{a, stepTarget("next-b")}
	s := r.handleStepError(a, errors.New("http 503 service unavailable"), "sync_failed", 0, 2, pushStep)
	if s.action != stepNext || called {
		t.Fatalf("non-last must failover in-list without expansion: action=%v called=%v", s.action, called)
	}
}
