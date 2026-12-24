package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/preflight"
)

// KAGGLE-ALIAS-503 B: [empty, ready] skips empty with a machine row and
// does not queue; the ready candidate is unaffected (PASS_TO_PASS).
func TestEmptyBackendSkipWithReady(t *testing.T) {
	plan := planCandidateWait("kaggle-balsercamps-3: relay 503（后端空载）", true)
	if plan.SupplyExhausted {
		t.Fatalf("has ready target, must not supply_exhaust: %+v", plan)
	}
	if len(plan.SkipRows) != 1 || !strings.Contains(plan.SkipRows[0], "failure_class=empty_backend") ||
		!strings.Contains(plan.SkipRows[0], "endpoint=kaggle-balsercamps-3") ||
		!strings.Contains(plan.SkipRows[0], "waited_ms=") {
		t.Fatalf("skip rows=%v", plan.SkipRows)
	}
	targets := []preflight.Target{{Backend: client.Backend{Name: "kaggle-balsercamps"}, Reason: "ready"}}
	start := time.Now()
	_, got, _ := waitForTargets(nil, context.Background(), &acpFlags{waitMax: 10 * time.Minute},
		preflight.Options{}, "pi", 200, "t-empty-ready", targets,
		"kaggle-balsercamps-3: relay 503（后端空载）", 10*time.Minute)
	if len(got) != 1 || got[0].Backend.Name != "kaggle-balsercamps" || time.Since(start) > 5*time.Second {
		t.Fatalf("ready must pass through immediately: got=%v elapsed=%v", got, time.Since(start))
	}
}

// All candidates empty: supply_exhausted immediately, no 10m queue burn.
func TestAllEmptySupplyExhaustedFast(t *testing.T) {
	rej := "kaggle-balsercamps-3: relay 503（后端空载）; kaggle-balsercamps-4: relay 503（后端空载）; kaggle-balsercamps-5: relay 503（后端空载）"
	plan := planCandidateWait(rej, false)
	if !plan.SupplyExhausted || len(plan.SkipRows) != 3 {
		t.Fatalf("plan=%+v", plan)
	}
	start := time.Now()
	started, got, out := waitForTargets(nil, context.Background(), &acpFlags{waitMax: 10 * time.Minute},
		preflight.Options{}, "pi", 200, "t-all-empty", nil, rej, 10*time.Minute)
	if time.Since(start) > 5*time.Second || !started.IsZero() || len(got) != 0 {
		t.Fatalf("must fail fast without queueing: elapsed=%v started=%v got=%v", time.Since(start), started, got)
	}
	if !strings.Contains(out, "supply_exhausted") || !strings.Contains(out, "failure_class=empty_backend") {
		t.Fatalf("rejected must carry supply_exhausted+empty_backend: %q", out)
	}
}

// True failures keep cooldown semantics, waited once and capped at 30s;
// backend_busy is never classified empty.
func TestCooldownWaitOnceCappedAndBusyNotEmpty(t *testing.T) {
	if plan := planCandidateWait("kaggle: kaggle cooldown: 8s left", false); plan.SupplyExhausted || plan.Wait != 8*time.Second {
		t.Fatalf("cooldown 8s plan=%+v", plan)
	}
	if plan := planCandidateWait("kaggle: kaggle cooldown: 5m left", false); plan.Wait != 30*time.Second {
		t.Fatalf("cooldown must cap at 30s once: %+v", plan)
	}
	plan := planCandidateWait("kaggle-balsercamps-3: backend_busy deferred_bind server busy", false)
	if plan.SupplyExhausted || len(plan.SkipRows) != 0 || plan.Wait != 30*time.Second {
		t.Fatalf("backend_busy must keep cooldown wait, not empty-skip: %+v", plan)
	}
	// Mixed empty + cooldown: empty skipped, only cooldown waits.
	plan = planCandidateWait("kaggle-balsercamps-3: relay 503（后端空载）; kaggle: kaggle cooldown: 8s left", false)
	if plan.SupplyExhausted || len(plan.SkipRows) != 1 || plan.Wait != 8*time.Second {
		t.Fatalf("mixed plan=%+v", plan)
	}
}

// Half-open: a previously empty endpoint that registers again gets exactly
// one canary slot; other ready targets wait for the canary verdict.
func TestHalfOpenCanaryOnlyOne(t *testing.T) {
	empty := map[string]bool{"kaggle-balsercamps-3": true}
	targets := []preflight.Target{
		{Backend: client.Backend{Name: "kaggle-balsercamps"}},
		{Backend: client.Backend{Name: "kaggle-balsercamps-3"}},
		{Backend: client.Backend{Name: "kaggle-balsercamps-2"}},
	}
	got, canary := filterHalfOpenCanary(empty, targets)
	if !canary || len(got) != 1 || got[0].Backend.Name != "kaggle-balsercamps-3" {
		t.Fatalf("canary got=%v canary=%v", got, canary)
	}
	got, canary = filterHalfOpenCanary(map[string]bool{}, targets)
	if canary || len(got) != 3 {
		t.Fatalf("no empty history must pass all: got=%v canary=%v", got, canary)
	}
}
